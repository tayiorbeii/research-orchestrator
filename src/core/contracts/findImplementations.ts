import { Schema } from "effect";
import { Integer, JsNumber, mutableArray, mutableStruct, optional } from "../../schemas/schemaHelpers.js";
import { executeBrief } from "../brief/executeBrief.js";
import { draftBriefFromGoal } from "../brief/draftBriefFromGoal.js";
import { validateBrief } from "../brief/validateBrief.js";
import { ResearchBriefSchema } from "../../schemas/researchBrief.js";
import { ResearchError } from "../errors.js";
import type { EvidenceProvider } from "../ports/EvidenceProvider.js";
import { LEGACY_MIGRATED_PROVIDER, trackRepoVisibility, type LegacyProviderTagged, type RunStore } from "../ports/ResearchRuntime.js";
import { writeArtifacts } from "../writeArtifacts.js";
import { runAnchors } from "../pipeline.js";
import type { ResearchRunV2 } from "../../schemas/researchRun.js";
import { LIVE_DEFAULT_MAX_CANDIDATES, resolveRunBudgets } from "../brief/runBudgets.js";

export const findImplementationsBaseInputSchema = mutableStruct({
  goal: optional(Schema.NonEmptyString).annotate({ description: "High-level research goal; adapted to the same brief engine." }),
  brief: optional(ResearchBriefSchema),
  resumeRunId: optional(Schema.NonEmptyString),
  budgetOverrides: optional(mutableStruct({
    maxQuestions: optional(Integer.check(Schema.isGreaterThanOrEqualTo(0))),
    queryUnits: optional(Integer.check(Schema.isGreaterThanOrEqualTo(0))),
    reconnaissanceReads: optional(Integer.check(Schema.isGreaterThanOrEqualTo(0))),
    fileReads: optional(Integer.check(Schema.isGreaterThanOrEqualTo(0))),
    fileReadsPerRepo: optional(Integer.check(Schema.isGreaterThanOrEqualTo(0))),
    refinementRounds: optional(Integer.check(Schema.isGreaterThanOrEqualTo(0))),
    refinementProbes: optional(Integer.check(Schema.isGreaterThanOrEqualTo(0))),
    deadlineMs: optional(Integer.check(Schema.isGreaterThan(0))),
  })).annotate({ description: "Explicitly requested budget changes applied to the supplied or drafted brief. Live modes default deadlineMs to 30 minutes." }),
  stack: optional(mutableArray(Schema.String)),
  mustHave: optional(mutableArray(Schema.String)),
  shouldHave: optional(mutableArray(Schema.String)),
  exclude: optional(mutableArray(Schema.String)),
  language: optional(Schema.String),
  maxCandidates: optional(Integer.check(Schema.isGreaterThan(0))),
  maxReposToProve: optional(Integer.check(Schema.isGreaterThan(0))),
  mode: optional(Schema.Literals(["mock", "github", "gh"])).annotate({ description: "Evidence provider mode; defaults to github." }),
  outDir: optional(Schema.NonEmptyString),
  noCache: optional(Schema.Boolean),
  pinRevisions: optional(Schema.Boolean).annotate({ description: "GitHub mode pins every repository observation to a commit SHA automatically; retained as an optional compatibility flag." }),
  deepwiki: optional(mutableStruct({
    enabled: optional(Schema.Boolean),
    maxAgeDays: optional(JsNumber),
    fallbackToExactEvidence: optional(Schema.Boolean),
  })),
});

export const findImplementationsInputSchema = findImplementationsBaseInputSchema.check(
  Schema.makeFilter((input) => Boolean(input.brief) !== Boolean(input.goal) || "Provide exactly one of brief or goal."),
  Schema.makeFilter((input) => !input.resumeRunId || !!input.brief || "Resuming requires a brief."),
);
export type FindImplementationsInput = Schema.Schema.Type<typeof findImplementationsInputSchema>;

export interface FindDependencies {
  provider: EvidenceProvider;
  runs: RunStore;
  noCache?: boolean;
  resumeRun?: ResearchRunV2;
  executeBrief?: typeof executeBrief;
  draftBriefFromGoal?: typeof draftBriefFromGoal;
  validateBrief?: typeof validateBrief;
  onBudgets?: (budgets: Parameters<typeof executeBrief>[0]["budgets"]) => void;
}

export async function loadFindParent(runs: RunStore, runId: string, providerName: EvidenceProvider["name"], briefId?: string): Promise<ResearchRunV2> {
  const parent = await runs.loadRun(runId);
  if (parent.schemaVersion !== 2 || !parent.brief || !parent.compiledProbes || !parent.probeOutcomes || !parent.providerName || parent.evidencePolicyVersion !== "phase2_claim_evidence_v2") {
    throw new ResearchError("invalid_resume", "Resume requires a compatible Phase 5 v2 brief run.");
  }
  const originalProvider = (parent as LegacyProviderTagged)[LEGACY_MIGRATED_PROVIDER] ?? parent.providerName;
  if (originalProvider !== providerName) {
    throw new ResearchError("invalid_resume", "Changing provider requires a fresh find. Keep --brief, remove --resume and use a new --out directory.");
  }
  if (parent.brief.id !== briefId) {
    throw new ResearchError("invalid_resume", "Resume requires the same brief identity as the parent run.");
  }
  if (!parent.budgetLedger) throw new ResearchError("invalid_resume", "Parent run has no budget ledger.");
  return parent as ResearchRunV2;
}

export async function findImplementations(parsed: FindImplementationsInput, deps: FindDependencies) {
  const { provider: rawProvider, runs } = deps;
  const { provider, visibility } = trackRepoVisibility(rawProvider);
  const resumeRun = parsed.resumeRunId
    ? deps.resumeRun ?? await loadFindParent(runs, parsed.resumeRunId, provider.name, parsed.brief?.id)
    : undefined;
  const draft = parsed.brief ?? (deps.draftBriefFromGoal ?? draftBriefFromGoal)(parsed.goal!, {
    ...(parsed.stack ? { ecosystems: parsed.stack } : {}),
    ...(parsed.language ? { languages: [parsed.language] } : {}),
  });
  const validation = (deps.validateBrief ?? validateBrief)(draft);
  if (validation.issues.length > 0) throw new ResearchError("invalid_feature_spec", `Invalid research brief: ${validation.issues.map((issue) => issue.code).join(", ")}`);
  const drafted = validation.brief;
  const brief = parsed.brief ? drafted : withLegacyTerms(drafted, [...(parsed.mustHave ?? []), ...(parsed.shouldHave ?? [])]);
  const effectiveMode = parsed.mode ?? (provider.name === "mock" ? "mock" : "github");
  const live = effectiveMode !== "mock";
  const budgets = resolveRunBudgets(brief.budgets, { live, overrides: parsed.budgetOverrides });
  deps.onBudgets?.(budgets);
  const run = await (deps.executeBrief ?? executeBrief)({ ...brief, budgets }, {
    provider,
    maxCandidates: parsed.maxCandidates ?? (live ? LIVE_DEFAULT_MAX_CANDIDATES : undefined),
    maxReposToProve: parsed.maxReposToProve,
    deterministic: !live,
    resumeLedger: resumeRun?.budgetLedger,
    resumeRun,
    parentRunId: resumeRun?.id,
    repoVisibility: live ? visibility : undefined,
  });
  const evidence = runAnchors(run);
  if (parsed.outDir) run.artifacts = await writeArtifacts(run, parsed.outDir, { evidence, ...(live ? { repoVisibility: visibility } : {}) });
  if (!parsed.noCache && !deps.noCache) {
    const savedPath = await runs.saveRun(run, { repoVisibility: visibility });
    if (!savedPath) {
      run.warnings.push("Run was not cached locally because repository visibility could not be confirmed as public.");
    }
  }

  return {
    runId: run.id,
    mode: effectiveMode,
    provider: provider.name,
    evidenceOrigin: run.evidenceOrigin,
    featureSpec: run.featureSpec,
    probes: run.probes,
    candidates: run.candidates,
    scoredCandidates: run.scoredCandidates,
    selectedRepos: run.selectedRepos,
    schemaVersion: run.schemaVersion,
    brief: run.brief,
    compiledProbes: run.compiledProbes,
    probeOutcomes: run.probeOutcomes,
    budgetLedger: run.budgetLedger,
    parentRunId: (run as typeof run & { parentRunId?: string }).parentRunId,
    observations: run.observations,
    assessments: run.assessments,
    coverage: run.coverage,
    outcome: run.outcome,
    candidateStates: run.candidateStates,
    explanationResults: run.explanationResults,
    // Keep anchors in JSON for downstream agents (docs/08_mcp_tool_spec.md).
    evidence,
    warnings: run.warnings,
    ...(parsed.outDir ? { artifacts: run.artifacts } : {}),
  };
}

function withLegacyTerms(brief: import("../../schemas/researchBrief.js").ResearchBrief, terms: string[]) {
  if (terms.length === 0 || brief.questions.length === 0) return brief;
  const known = new Set(brief.vocabulary.map((term) => term.text.toLowerCase()));
  const additions = terms.filter((term) => !known.has(term.toLowerCase())).map((text, index) => ({
    id: `legacy_hint_${index + 1}`, text, questionIds: [brief.questions[0]!.id], kind: "domain_phrase" as const,
    origin: "user_supplied" as const, status: "observed" as const,
  }));
  return { ...brief, vocabulary: [...brief.vocabulary, ...additions] };
}
