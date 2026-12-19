import { Schema } from "effect";
import { Integer, mutableArray, mutableStruct, optional } from "../../schemas/schemaHelpers.js";
import { executeBrief, RUN_SLUG_ERROR, sanitizeRunKey } from "../brief/executeBrief.js";
import { draftBriefFromGoal } from "../brief/draftBriefFromGoal.js";
import { validateBrief } from "../brief/validateBrief.js";
import { ResearchBriefSchema } from "../../schemas/researchBrief.js";
import { ResearchError } from "../errors.js";
import type { EvidenceProvider } from "../ports/EvidenceProvider.js";
import type { QuotaSnapshot } from "../ports/QuotaCoordinator.js";
import {
  LEGACY_MIGRATED_PROVIDER,
  trackRepoVisibility,
  verifyLiveRepoVisibility,
  type FindQuotaHooks,
  type LegacyProviderTagged,
  type RepoVisibilityState,
  type RunStore,
} from "../ports/ResearchRuntime.js";
import { writeArtifacts } from "../writeArtifacts.js";
import { runAnchors } from "../pipeline.js";
import type { ResearchRunV2 } from "../../schemas/researchRun.js";
import { LIVE_DEFAULT_MAX_CANDIDATES, resolveRunBudgets } from "../brief/runBudgets.js";
import { deriveBriefCoverage } from "../assessment/briefCoverage.js";

export const findSlugSchema = Schema.String.check(Schema.makeFilter((slug) => !!sanitizeRunKey(slug) || RUN_SLUG_ERROR));

export const findImplementationsBaseInputSchema = mutableStruct({
  goal: optional(Schema.NonEmptyString).annotate({ description: "High-level research goal; adapted to the same brief engine." }),
  brief: optional(ResearchBriefSchema),
  slug: optional(findSlugSchema).annotate({ description: "Override the run ID slug. Lowercased and sanitized to at most 80 characters." }),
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
});

export const findImplementationsInputSchema = findImplementationsBaseInputSchema.check(
  Schema.makeFilter((input) => Boolean(input.brief) !== Boolean(input.goal) || "Provide exactly one of brief or goal."),
  Schema.makeFilter((input) => !input.resumeRunId || !!input.brief || "Resuming requires a brief."),
);
export type FindImplementationsInput = Schema.Schema.Type<typeof findImplementationsInputSchema>;

export interface FindDependencies extends FindQuotaHooks {
  provider: EvidenceProvider;
  runs: RunStore;
  noCache?: boolean;
  signal?: AbortSignal;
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
  const { provider: rawProvider, runs, signal } = deps;
  signal?.throwIfAborted();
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
  const now = Date.now();
  const deadlineAt = now + budgets.deadlineMs;
  deps.onDeadline?.(deadlineAt);
  reportCodeSearchQuota(deps.quotaSnapshot, now, deadlineAt);
  let run = await (deps.executeBrief ?? executeBrief)({ ...brief, budgets }, {
    provider,
    signal,
    slug: parsed.slug,
    maxCandidates: parsed.maxCandidates ?? (live ? LIVE_DEFAULT_MAX_CANDIDATES : undefined),
    maxReposToProve: parsed.maxReposToProve,
    deterministic: !live,
    resumeLedger: resumeRun?.budgetLedger,
    resumeRun,
    parentRunId: resumeRun?.id,
    repoVisibility: live ? visibility : undefined,
  });
  signal?.throwIfAborted();
  const evidence = runAnchors(run);
  if (live) {
    const publicBefore = new Set<string>();
    for (const [key, state] of visibility) {
      if (state === "public") publicBefore.add(key);
    }
    const reposToVerify = collectPublicReposForReverification(run, evidence, visibility);
    await mapWithConcurrency(reposToVerify, 4, (repo) => verifyLiveRepoVisibility(provider, repo, signal), signal);
    const downgradedRepos = new Set<string>();
    for (const key of publicBefore) {
      if (visibility.get(key) !== "public") downgradedRepos.add(key);
    }
    if (downgradedRepos.size > 0 || run.warnings.some((warning) => SOURCE_REF_PREFIX_RE.test(warning))) {
      for (let index = 0; index < run.warnings.length; index += 1) {
        const warning = run.warnings[index]!;
        const prefix = SOURCE_REF_PREFIX_RE.exec(warning);
        if (!prefix || !isValidRepoSlug(prefix[1]!)) continue;
        const repoKey = prefix[1]!.toLowerCase();
        if (downgradedRepos.has(repoKey) || (visibility.get(repoKey) !== "public" && QUOTED_SOURCE_REF_RE.test(warning))) {
          run.warnings[index] = `source reference: ${prefix[1]!}: details omitted for private or unconfirmed-visibility repository.`;
        }
      }
    }
  }
  if (parsed.outDir) run.artifacts = await writeArtifacts(run, parsed.outDir, { evidence, ...(live ? { repoVisibility: visibility } : {}) });
  if (!parsed.noCache && !deps.noCache) {
    const savedPath = await runs.saveRun(run, { repoVisibility: visibility });
    if (!savedPath) {
      run.warnings.push("Run was not cached locally because repository visibility could not be confirmed as public.");
    }
  }

  if (live) run = publicFindRun(run, visibility);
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
    evidence: live ? runAnchors(run) : evidence,
    warnings: run.warnings,
    ...(parsed.outDir ? { artifacts: run.artifacts } : {}),
  };
}

function publicFindRun(run: ResearchRunV2, visibility: ReadonlyMap<string, RepoVisibilityState>): ResearchRunV2 {
  const isPublic = (repo: string) => visibility.get(repo.toLowerCase()) === "public";
  const candidates = run.candidates.filter(({ repo }) => isPublic(repo)).map((candidate) => ({
    ...candidate,
    candidateSignals: candidate.candidateSignals.map((signal) => signal.evidence
      ? { ...signal, evidence: signal.evidence.filter(({ repo }) => isPublic(repo ?? candidate.repo)) }
      : signal),
  }));
  const observations = run.observations.filter(({ repo }) => repo === undefined || isPublic(repo));
  // Each brief assessment is bound to one subject and uses only that subject's observations.
  const assessments = run.assessments.filter(({ subject }) => isPublic(subject.repo));
  const probeOutcomes = run.probeOutcomes?.map((probe) => ({
    ...probe,
    resultIds: probe.resultIds.filter((id) => isPublic(id.split(":", 1)[0]!)),
  }));
  const derived = run.brief && run.outcome.status !== "needs_input" && (
    candidates.length !== run.candidates.length || observations.length !== run.observations.length ||
    assessments.length !== run.assessments.length
  ) ? deriveBriefCoverage({
      brief: run.brief, candidateRepos: candidates.map(({ repo }) => repo), observations, assessments,
      probes: run.probesV2 ?? run.compiledProbes ?? [], probeOutcomes: probeOutcomes ?? [], providerName: run.providerName,
    }) : undefined;
  return {
    ...run, ...derived, candidates, observations, assessments, probeOutcomes,
    scoredCandidates: run.scoredCandidates.filter(({ repo }) => isPublic(repo)),
    selectedRepos: run.selectedRepos.filter(isPublic),
    candidateStates: run.candidateStates.filter(({ repo }) => isPublic(repo)),
    explanationResults: run.explanationResults.filter(({ repo }) => isPublic(repo)),
  };
}

function reportCodeSearchQuota(readSnapshot: FindQuotaHooks["quotaSnapshot"], now: number, deadlineAt: number): void {
  let snapshot: QuotaSnapshot | undefined;
  try {
    snapshot = readSnapshot?.();
  } catch {
    // A failed quota read must not prevent the run.
    return;
  }
  if (snapshot?.resource !== "code_search" || !Number.isFinite(snapshot.remaining) || !Number.isFinite(snapshot.limit)) return;
  const { remaining, limit, resetsAt } = snapshot;
  let line = `[research-orchestrator] quota: code_search ${remaining}/${limit} remaining`;
  if (resetsAt !== undefined && Number.isFinite(resetsAt)) {
    line += `, resets in ${Math.ceil(Math.max(0, resetsAt - now) / 1_000)}s`;
    if (resetsAt > deadlineAt) line += "; reset is after this run's deadline — stagger parallel runs (≤2 live runs per GitHub identity)";
  }
  process.stderr.write(`${line}\n`);
}

const SOURCE_REF_PREFIX_RE = /^\s*source reference\s*:\s*([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\s*:/i;
const QUOTED_SOURCE_REF_RE = /\breferences \S+ \([\s\S]+\); (?:scheduled within the file-read budget|not read because the repository file-read budget was exhausted)\.\s*$/;

function isValidRepoSlug(repo: string): boolean {
  const [owner, name, extra] = repo.split("/");
  return Boolean(
    owner && /^[\w-]+$/.test(owner) &&
    name && /^[\w.-]+$/.test(name) && !/^\.{1,2}$/.test(name) &&
    extra === undefined,
  );
}

function collectPublicReposForReverification(
  run: ResearchRunV2,
  evidence: ReturnType<typeof runAnchors>,
  visibility: ReadonlyMap<string, RepoVisibilityState>,
): string[] {
  const unique = new Map<string, string>();
  const add = (repo: string | undefined) => {
    if (!repo) return;
    const key = repo.toLowerCase();
    if (!unique.has(key) && visibility.get(key) === "public") {
      unique.set(key, repo);
    }
  };
  for (const candidate of run.candidates) add(candidate.repo);
  for (const scored of run.scoredCandidates) add(scored.repo);
  for (const repo of run.selectedRepos) add(repo);
  for (const explanation of run.explanations) add(explanation.repo);
  for (const entry of run.explanationResults ?? []) {
    add(entry.repo);
    if (entry.status === "succeeded") add(entry.explanation.repo);
  }
  for (const observation of run.observations ?? []) add(observation.repo);
  for (const assessment of run.assessments ?? []) add(assessment.subject.repo);
  for (const seed of run.brief?.seeds ?? []) add(seed.repo);
  for (const anchor of evidence) add(anchor.repo);
  for (const warning of run.warnings) {
    const prefix = SOURCE_REF_PREFIX_RE.exec(warning);
    if (prefix && isValidRepoSlug(prefix[1]!)) add(prefix[1]!);
  }
  return [...unique.values()];
}

async function mapWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<unknown>,
  signal?: AbortSignal,
): Promise<void> {
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const settled = await Promise.allSettled(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length && !signal?.aborted) {
        const current = items[nextIndex]!;
        nextIndex += 1;
        await worker(current);
      }
    }),
  );
  signal?.throwIfAborted();
  const failure = settled.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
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
