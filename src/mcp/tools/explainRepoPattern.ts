import { Schema } from "effect";
import { Integer, JsNumber, decodeStrictSync, mutableArray, mutableStruct, optional } from "../../schemas/schemaHelpers.js";
import { FeatureSpecSchema, type RepoPatternExplanation, type CandidateRepo, type ScoredCandidate, type RepoExplanationResult, type ResearchRunV2 } from "../../schemas/index.js";
import { extractPattern } from "../../core/extractPattern.js";
import { scoreCandidate } from "../../core/scoreCandidate.js";
import { MockEvidenceProvider } from "../../adapters/MockEvidenceProvider.js";
import { HybridRepoExplainer } from "../../adapters/HybridRepoExplainer.js";
import { candidateShell, type ExplainOutput, type RepoExplainer } from "../../adapters/EvidenceProvider.js";
import { DeepWikiOrientationExplainer } from "../../adapters/deepwiki-mcp/index.js";
import { EVIDENCE_POLICY_VERSION, RESEARCH_RUN_V2_EVIDENCE_POLICY_VERSION } from "../../core/evidencePolicy.js";
import { FileResearchCache } from "../../cache/FileResearchCache.js";
import { inferRepoVisibility, trackRepoVisibility } from "../../core/ports/ResearchRuntime.js";
import { resolveManagedEvidenceProvider, type LiveLayerOptions } from "../../surfaces/layers.js";
import { deriveCoverage } from "../../core/assessment/coverage.js";
import type { SourceObservation } from "../../schemas/researchContracts.js";

export const explainRepoPatternInputSchema = mutableStruct({
  featureSpec: FeatureSpecSchema,
  repos: mutableArray(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  questions: optional(mutableArray(Schema.String)),
  preferDeepWiki: optional(Schema.Boolean),
  fallbackToExactEvidence: optional(Schema.Boolean),
  freshnessPolicy: optional(mutableStruct({
    maxAgeDays: optional(JsNumber.check(Schema.isGreaterThan(0))),
    requireCommitCheck: optional(Schema.Boolean),
  })),
  maxFiles: optional(Integer.check(Schema.isGreaterThan(0))),
  mode: optional(Schema.Literals(["mock", "github", "gh"])),
});
export type ExplainRepoPatternInput = Schema.Schema.Type<typeof explainRepoPatternInputSchema>;

export interface ExplainRepoPatternOptions extends LiveLayerOptions {
  deepwikiExplainer?: RepoExplainer;
}

/**
 * research.explainRepoPattern — answer implementation questions for selected
 * repos through the hybrid flow (docs/05): DeepWiki MCP orientation for
 * confirmed public repos, while every free-form answer remains unverified. Read
 * excerpts support only narrow statements about what a source says.
 */
export async function explainRepoPattern(input: unknown, options: ExplainRepoPatternOptions = {}) {
  const parsed = decodeStrictSync(explainRepoPatternInputSchema, input);
  const warnings: string[] = [];
  const explanations: RepoPatternExplanation[] = [];
  const explanationResults: RepoExplanationResult[] = [];
  const observations: SourceObservation[] = [];
  const candidates: CandidateRepo[] = [];
  const scoredCandidates: ScoredCandidate[] = [];

  const mode = parsed.mode ?? "mock";
  const managed = await resolveManagedEvidenceProvider({ ...options, mode });
  try {
    const rawProvider = managed.provider;
    const { provider, visibility } = trackRepoVisibility(rawProvider);

    const useDeepWiki = parsed.preferDeepWiki !== false && (Boolean(options.deepwikiExplainer) || mode !== "mock");
    const deepwiki: RepoExplainer | undefined = useDeepWiki
      ? (options.deepwikiExplainer ??
        new DeepWikiOrientationExplainer({
          getVisibility: async (ref) => {
            try {
              const meta = await provider.getRepoMetadata({ repo: ref.repo });
              const inferred = inferRepoVisibility(meta);
              return inferred === "internal" ? "private" : inferred;
            } catch {
              return "unknown";
            }
          },
        }))
      : undefined;

    const mockCandidates =
      rawProvider instanceof MockEvidenceProvider ? await rawProvider.getCandidates() : [];

    const hybrid = new HybridRepoExplainer({
      provider,
      explainer: deepwiki,
      fallbackWhenStale: parsed.fallbackToExactEvidence !== false,
      maxAgeDays: parsed.freshnessPolicy?.maxAgeDays,
      maxFiles: parsed.maxFiles,
      resolveCandidate: async (ref) => mockCandidates.find((c) => c.repo === ref.repo),
    });

    const questions = parsed.questions ?? DEFAULT_QUESTIONS;
    const checkedAt = new Date().toISOString();

    for (const repo of parsed.repos) {
      try {
        const out = await hybrid.explain({
          repo: { repo },
          feature: parsed.featureSpec,
          questions,
          freshnessPolicy: parsed.freshnessPolicy,
        });
        warnings.push(...out.warnings);
        observations.push(...(out.observations ?? []));

        const anchors = out.anchors ?? [];
        const candidate = mockCandidates.find((item) => item.repo === repo) ?? {
          ...candidateShell(repo),
          discoveredBy: [],
          matchedPaths: anchors.map((anchor) => anchor.path),
          candidateSignals: [],
        };
        const scored = scoreCandidate(parsed.featureSpec, candidate, anchors);
        const pattern = extractPattern(parsed.featureSpec, [scored], anchors);
        const source = sourceFromProvider(out.provider);
        const stripConfidence = source === "deepwiki" || source === "hybrid";
        const explanation: RepoPatternExplanation = {
          repo,
          evidencePolicyVersion: EVIDENCE_POLICY_VERSION,
          evidenceOrigin:
            anchors.some((anchor) => anchor.provider === "mock") || out.provider === "mock"
              ? "synthetic_mock"
              : "repository_observation",
          source,
          ...(out.freshness
            ? {
                freshness: {
                  checkedAt,
                  lastIndexedAt: out.freshness.lastIndexedAt,
                  indexedCommit: out.freshness.indexedCommit,
                  stale: out.freshness.stale,
                },
              }
            : {}),
          answers: out.answers.map((answer) => {
            const { confidence, ...rest } = answer;
            const omitConfidence = stripConfidence || answer.source === "deepwiki";
            return {
              ...rest,
              verified: false,
              ...(!omitConfidence && confidence !== undefined ? { confidence: Math.min(confidence, 0.5) } : {}),
            };
          }),
          implementationMap: pattern.implementationMap,
          warnings: scored.missingProof.map((message) => `missingProof: ${message}`),
        };
        explanations.push(explanation);
        candidates.push(candidate);
        scoredCandidates.push(scored);
        explanationResults.push({ repo, status: "succeeded", explanation });
      } catch (error) {
        const message = (error as Error).message || "Repository explanation failed.";
        warnings.push(`Explanation failed for ${repo}: ${message}`);
        explanationResults.push({ repo, status: "failed", error: message, errorClass: (error as Error).name });
        const [owner = "unknown", name = repo] = repo.split("/");
        candidates.push({ repo, owner, name, discoveredBy: [], matchedPaths: [], candidateSignals: [] });
      }
    }
    const candidateStates = candidates.map((candidate) => ({
      repo: candidate.repo,
      state: explanationResults.find((result) => result.repo === candidate.repo)?.status === "failed" ? "unavailable" as const : "inspected" as const,
    }));
    const { coverage, outcome } = deriveCoverage({
      spec: parsed.featureSpec, candidates: candidates.map((candidate) => candidate.repo), states: candidateStates,
      observations, assessments: [],
    });
    const now = new Date();
    const runId = `run_explain_${now.getTime()}_${Math.random().toString(36).slice(2, 8)}`;
    const run: ResearchRunV2 = {
      id: runId, schemaVersion: 2 as const, evidencePolicyVersion: RESEARCH_RUN_V2_EVIDENCE_POLICY_VERSION,
      providerName: provider.name,
      evidenceOrigin: mode === "mock" ? "synthetic_mock" as const : "repository_observation" as const,
      createdAt: now.toISOString(), goal: parsed.featureSpec.goal, featureSpec: parsed.featureSpec,
      probes: [], candidates, scoredCandidates, selectedRepos: parsed.repos,
      explanations, artifacts: [], warnings: [...new Set(warnings)], observations,
      assessments: [], coverage, outcome, candidateStates, explanationResults,
    };
    if (!options.noCache) {
      const saved = await new FileResearchCache(options.cacheDir).saveRun(run, { repoVisibility: visibility });
      if (!saved) {
        run.warnings.push("Run was not cached locally because repository visibility could not be confirmed as public.");
      }
    }
    return { runId, explanations, explanationResults, candidateStates, coverage, outcome, warnings: run.warnings };
  } finally {
    await managed.close();
  }
}

function sourceFromProvider(
  provider: ExplainOutput["provider"],
): RepoPatternExplanation["source"] {
  return provider === "github-fallback" ? "github_fallback" : provider;
}

const DEFAULT_QUESTIONS = [
  "Where is this feature wired from entry point to provider/client?",
  "Which files define provider/configuration?",
  "Which environment variables are required?",
];
