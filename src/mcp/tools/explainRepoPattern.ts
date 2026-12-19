import { Schema } from "effect";
import { Integer, JsNumber, decodeStrictSync, mutableArray, mutableStruct, optional } from "../../schemas/schemaHelpers.js";
import { FeatureSpecSchema, type RepoPatternExplanation, type CandidateRepo, type ScoredCandidate, type RepoExplanationResult, type ResearchRunV2 } from "../../schemas/index.js";
import { extractPattern } from "../../core/extractPattern.js";
import { scoreCandidate } from "../../core/scoreCandidate.js";
import { MockEvidenceProvider } from "../../adapters/MockEvidenceProvider.js";
import { HybridRepoExplainer } from "../../adapters/HybridRepoExplainer.js";
import { candidateShell, type ExplainOutput, type RepoExplainer, type RepoRef } from "../../adapters/EvidenceProvider.js";
import { DeepWikiOrientationExplainer } from "../../adapters/deepwiki-mcp/index.js";
import { ResearchError } from "../../core/errors.js";
import { EVIDENCE_POLICY_VERSION, RESEARCH_RUN_V2_EVIDENCE_POLICY_VERSION } from "../../core/evidencePolicy.js";
import { FileResearchCache } from "../../cache/FileResearchCache.js";
import { resolveCacheDir } from "../../cache/cacheDir.js";
import { trackRepoVisibility, verifyLiveRepoVisibility } from "../../core/ports/ResearchRuntime.js";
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
  signal?: AbortSignal;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new ResearchError("deepwiki_unavailable", "Repository orientation aborted."));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new ResearchError("deepwiki_unavailable", "Repository orientation aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

function guardPublicExplainer(
  inner: RepoExplainer,
  resolveVisibility: (ref: RepoRef, signal?: AbortSignal) => Promise<"public" | "private" | "unknown">,
  defaultSignal?: AbortSignal,
): RepoExplainer {
  return {
    async canExplain(repo) {
      const state = await resolveVisibility(repo, defaultSignal);
      if (state !== "public") {
        return {
          provider: "deepwiki",
          available: false,
          reason: state === "private"
            ? "DeepWiki refuses private repositories; only confirmed public repositories are permitted."
            : "DeepWiki requires a confirmed public repository.",
        };
      }
      return inner.canExplain({ ...repo, visibility: "public" } as RepoRef);
    },
    async explain(input) {
      const signal = input.signal ?? defaultSignal;
      if (signal?.aborted) {
        throw new ResearchError("deepwiki_unavailable", "Repository orientation aborted.");
      }
      const state = await resolveVisibility(input.repo, signal);
      if (state !== "public") {
        throw new ResearchError(
          "access_denied",
          state === "private"
            ? "DeepWiki refuses private repositories; only confirmed public repositories are permitted."
            : "DeepWiki requires a confirmed public repository.",
          { recoverable: false },
        );
      }
      return inner.explain({
        ...input,
        ...(signal ? { signal } : {}),
        repo: { ...input.repo, visibility: "public" } as RepoRef,
      });
    },
  };
}

/**
 * research.explainRepoPattern — answer implementation questions for selected
 * repos through the hybrid flow (docs/05): DeepWiki MCP orientation for
 * confirmed public repos, while every free-form answer remains unverified. Read
 * excerpts support only narrow statements about what a source says.
 */
export async function explainRepoPattern(input: unknown, options: ExplainRepoPatternOptions = {}) {
  if (options.signal?.aborted) {
    throw new ResearchError("deepwiki_unavailable", "Repository orientation aborted.");
  }
  const parsed = decodeStrictSync(explainRepoPatternInputSchema, input);
  const warnings: string[] = [];
  const explanations: RepoPatternExplanation[] = [];
  const explanationResults: RepoExplanationResult[] = [];
  const observations: SourceObservation[] = [];
  const candidates: CandidateRepo[] = [];
  const scoredCandidates: ScoredCandidate[] = [];

  const mode = parsed.mode ?? "mock";
  const cacheDir = resolveCacheDir(options.cacheDir);
  const managed = await resolveManagedEvidenceProvider({ ...options, cacheDir, mode });
  try {
    const rawProvider = managed.provider;
    const { provider, visibility } = trackRepoVisibility(rawProvider);

    const resolveRepoVisibility = async (
      ref: RepoRef,
      signal: AbortSignal | undefined = options.signal,
    ): Promise<"public" | "private" | "unknown"> => {
      try {
        const observed = await raceWithAbort(verifyLiveRepoVisibility(provider, ref.repo), signal);
        return observed.visibility === "internal" ? "private" : observed.visibility;
      } catch (error) {
        if (error instanceof ResearchError && error.code === "deepwiki_unavailable" && signal?.aborted) {
          throw error;
        }
        return "unknown";
      }
    };

    const useDeepWiki = parsed.preferDeepWiki !== false && (Boolean(options.deepwikiExplainer) || mode !== "mock");
    const rawExplainer = useDeepWiki
      ? (options.deepwikiExplainer ??
        new DeepWikiOrientationExplainer({
          ...(options.deepwikiEndpoint ? { endpoint: options.deepwikiEndpoint } : {}),
          getVisibility: (ref) => resolveRepoVisibility(ref, options.signal),
        }))
      : undefined;
    const deepwiki: RepoExplainer | undefined = rawExplainer
      ? guardPublicExplainer(rawExplainer, resolveRepoVisibility, options.signal)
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
      if (options.signal?.aborted) {
        throw new ResearchError("deepwiki_unavailable", "Repository orientation aborted.");
      }
      try {
        const out = await raceWithAbort(
          hybrid.explain({
            repo: { repo },
            feature: parsed.featureSpec,
            questions,
            ...(options.signal ? { signal: options.signal } : {}),
            freshnessPolicy: parsed.freshnessPolicy,
          }),
          options.signal,
        );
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
            const omitConfidence = stripConfidence || answer.source === "deepwiki" || answer.source === "hybrid";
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
      if (mode !== "mock") {
        const reposToVerify = new Map<string, string>();
        const addRepo = (repo: string | undefined) => {
          if (!repo) return;
          const key = repo.toLowerCase();
          if (!reposToVerify.has(key) && visibility.get(key) === "public") {
            reposToVerify.set(key, repo);
          }
        };
        for (const candidate of candidates) addRepo(candidate.repo);
        for (const repo of parsed.repos) addRepo(repo);
        for (const explanation of explanations) addRepo(explanation.repo);
        for (const observation of observations) addRepo(observation.repo);
        for (const repo of reposToVerify.values()) {
          await raceWithAbort(verifyLiveRepoVisibility(provider, repo), options.signal);
        }
      }
      const saved = await new FileResearchCache(cacheDir).saveRun(run, { repoVisibility: visibility });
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
