import { Schema } from "effect";
import { Integer, mutableArray, mutableStruct, optional } from "../../schemas/schemaHelpers.js";
import { intendedRepoPaths } from "../brief/compileProbes.js";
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
import { deriveBriefCandidateSelection, deriveBriefCoverage } from "../assessment/briefCoverage.js";
import { projectSearchOutcome } from "../ports/searchCodeReceipt.js";
import { redactStringValues } from "../redact.js";

const NOT_CACHED = "Run was not cached locally because repository visibility could not be confirmed as public.";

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
  const now = deps.quotaNow?.() ?? Date.now();
  const deadlineAt = now + budgets.deadlineMs;
  deps.onDeadline?.(deadlineAt);
  reportCodeSearchQuota(deps.quotaSnapshot, now, deadlineAt, parsed.noCache === true || deps.noCache === true);
  let run = await (deps.executeBrief ?? executeBrief)({ ...brief, budgets }, {
    provider,
    signal,
    deadlineAt,
    ...(deps.quotaNow ? { now: () => new Date(deps.quotaNow!()) } : {}),
    registerBlockedCodeSearch: deps.registerBlockedCodeSearch,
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
  let cacheRun = !parsed.noCache && !deps.noCache;
  if (live) {
    const intendedScopes = intendedRepoPaths(brief);
    const repos = [...new Set([...referencedRepos(run), ...intendedScopes.keys()])];
    const reposToVerify = repos.filter((repo) => visibility.get(repo.toLowerCase()) === "public");
    await mapWithConcurrency(reposToVerify, 4, (repo) => verifyLiveRepoVisibility(provider, repo, signal), signal);
    const dropped = repos.filter((repo) => visibility.get(repo.toLowerCase()) !== "public");
    run = publicFindRun(run, visibility, dropped, intendedScopes);
    if (cacheRun && dropped.length > 0) {
      cacheRun = false;
      run.warnings.push(NOT_CACHED);
    }
  }
  const evidence = runAnchors(run);
  if (parsed.outDir) run.artifacts = await writeArtifacts(run, parsed.outDir, { evidence, ...(live ? { repoVisibility: visibility } : {}) });
  if (cacheRun) {
    const savedPath = await runs.saveRun(run, { repoVisibility: visibility });
    if (!savedPath) {
      run.warnings.push(NOT_CACHED);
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

function publicFindRun(
  run: ResearchRunV2, visibility: ReadonlyMap<string, RepoVisibilityState>, dropped: readonly string[],
  intendedScopes: ReadonlyMap<string, ReadonlySet<string>>,
): ResearchRunV2 {
  const isPublic = (repo: string) => visibility.get(repo.toLowerCase()) === "public";
  let withheld = 0;
  const keep = <T>(entries: T[], allowed: (entry: T) => boolean) => {
    const filtered = entries.filter(allowed);
    withheld += entries.length - filtered.length;
    return filtered;
  };
  const publicEntries = <T extends { repo: string }>(entries: T[]) => keep(entries, ({ repo }) => isPublic(repo));
  const brief = run.brief && { ...run.brief, seeds: publicEntries(run.brief.seeds) };
  const diagnosticTerms = new Set<string>();
  const addPaths = (repo: string, paths: readonly string[]) => {
    if (!isPublic(repo)) for (const path of paths) diagnosticTerms.add(path.toLowerCase());
  };
  for (const candidate of run.candidates) addPaths(candidate.repo, candidate.matchedPaths);
  for (const seed of run.brief?.seeds ?? []) addPaths(seed.repo, seed.paths ?? []);
  for (const { repo, path } of run.observations) if (repo && path) addPaths(repo, [path]);
  for (const { repo, path } of run.budgetLedger?.exhaustion?.referencedFiles ?? []) addPaths(repo, [path]);
  for (const probe of run.probeOutcomes ?? []) {
    for (const id of probe.resultIds) {
      const separator = id.indexOf(":");
      if (separator !== -1) addPaths(id.slice(0, separator), [id.slice(separator + 1)]);
    }
  }
  for (const { codeScope } of run.compiledProbes ?? []) {
    if (!codeScope) continue;
    const scopePaths = codeScope.qualifiers.flatMap(({ name, value }) => name === "path" || name === "filename" ? [value] : []);
    if (codeScope.exactPath) scopePaths.push(codeScope.exactPath);
    for (const { name, value } of codeScope.qualifiers) {
      if (name === "repo" && isValidRepoSlug(value)) addPaths(value, scopePaths);
    }
  }
  for (const [repo, paths] of intendedScopes) {
    for (const path of paths) addPaths(repo, pathScopeParts(path));
  }
  // Only successful public reads or accepted public hits corroborate a path.
  const publicPaths = new Set([
    ...run.observations.flatMap(({ repo, kind, path, readStatus }) =>
      repo && isPublic(repo) && kind === "repository_file" && path &&
      (readStatus === "complete" || readStatus === "partial") ? [path] : []),
    ...(run.probeOutcomes ?? []).flatMap(({ resultIds }) => resultIds.flatMap((id) => {
      const separator = id.indexOf(":");
      return separator > 0 && isPublic(id.slice(0, separator)) ? [id.slice(separator + 1)] : [];
    })),
  ].flatMap(pathScopeParts));
  const scopePattern = (terms: Iterable<string>) => {
    const alternatives = [...terms].filter(Boolean).sort((left, right) => right.length - left.length)
      .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    return alternatives ? new RegExp(`(?<![\\w-])(?:${alternatives})(?![\\w-])`, "gi") : undefined;
  };
  const hiddenPath = scopePattern(diagnosticTerms);
  const hiddenRepo = scopePattern(dropped);
  const redactRepoAliases = (text: string) => hiddenRepo ? text.replace(hiddenRepo, "[withheld]") : text;
  const includesWithheldRepo = (text: string | undefined) =>
    text !== undefined && redactRepoAliases(text) !== text;
  const redactWithheldText = (text: string) => redactRepoAliases(hiddenPath ? text.replace(hiddenPath, (match) =>
    publicPaths.has(match) ? match : "[withheld]",
  ) : text);
  const containsWithheldDetail = (message: string | undefined) =>
    message !== undefined && redactWithheldText(message) !== message;
  const publicReadPath = (path: string) =>
    !includesWithheldRepo(path) && (publicPaths.has(path) || !containsWithheldDetail(path));
  const filterSignals = (signals: ResearchRunV2["candidates"][number]["candidateSignals"], fallbackRepo: string) =>
    signals.map((signal) => signal.evidence
      ? { ...signal, evidence: keep(signal.evidence, ({ repo, path }) => isPublic(repo ?? fallbackRepo) && publicReadPath(path)) }
      : signal);
  const candidates = publicEntries(run.candidates).map((candidate) => ({
    ...candidate,
    matchedPaths: keep(candidate.matchedPaths, publicReadPath),
    candidateSignals: filterSignals(candidate.candidateSignals, candidate.repo),
  }));
  const observations = keep(run.observations, ({ repo, path, readStatus }) =>
    (repo === undefined || isPublic(repo)) &&
    (!path || !includesWithheldRepo(path) && (readStatus !== "failed" && readStatus !== "unavailable" || publicReadPath(path))));
  const publicObservationIds = new Set(observations.map(({ id }) => id));
  const withheldObservationIds = new Set(run.observations.flatMap(({ id }) => publicObservationIds.has(id) ? [] : [id]));
  const assessments = keep(run.assessments, ({ subject, requiredObservationIds }) =>
    isPublic(subject.repo) && !requiredObservationIds.some((id) => withheldObservationIds.has(id)));

  const warnings = keep(run.warnings, (warning) =>
    !containsWithheldDetail(warning) && !(dropped.length > 0 && /^Probe \S+ failed:/.test(warning)));
  const probeOutcomes = run.probeOutcomes?.map((probe) => {
    const resultIds = keep(probe.resultIds, (id) => {
      const separator = id.indexOf(":");
      return separator > 0 && isPublic(id.slice(0, separator)) && publicReadPath(id.slice(separator + 1));
    });
    const { reason, ...receipt } = projectSearchOutcome(probe, resultIds, containsWithheldDetail(probe.basis));
    const omitReason = containsWithheldDetail(reason) || (dropped.length > 0 && probe.status === "failed" && reason !== undefined);
    withheld += Number(omitReason) + Number(containsWithheldDetail(probe.basis));
    return { ...receipt, ...(!omitReason && reason !== undefined ? { reason } : {}) };
  });
  const ledger = run.budgetLedger;
  const budgetLedger = ledger && {
    ...ledger,
    consumed: {
      ...ledger.consumed,
      fileReadsByRepo: Object.fromEntries(keep(Object.entries(ledger.consumed.fileReadsByRepo), ([repo]) => isPublic(repo))),
    },
    ...(ledger.exhaustion && { exhaustion: {
      questions: keep(ledger.exhaustion.questions, ({ reason }) => !containsWithheldDetail(reason)),
      repositories: keep(ledger.exhaustion.repositories, ({ repo, reason }) => isPublic(repo) && !containsWithheldDetail(reason)),
      referencedFiles: keep(ledger.exhaustion.referencedFiles, ({ repo, path, reason }) =>
        isPublic(repo) && publicReadPath(path) && !containsWithheldDetail(reason)),
    } }),
  };
  const publicCoverageInput = brief && run.outcome.status !== "needs_input" && dropped.length > 0 ? {
    brief, candidateRepos: candidates.map(({ repo }) => repo), observations, assessments,
    probes: run.probesV2 ?? run.compiledProbes ?? [], probeOutcomes: probeOutcomes ?? [], providerName: run.providerName,
  } : undefined;
  const derived = publicCoverageInput ? deriveBriefCoverage(publicCoverageInput) : undefined;
  const projectedSelection = publicCoverageInput ? deriveBriefCandidateSelection(publicCoverageInput) : undefined;
  const request = {
    goal: run.goal, featureSpec: run.featureSpec, brief,
    probes: run.probes, probesV2: run.probesV2, compiledProbes: run.compiledProbes, assessments,
    coverage: (derived?.coverage ?? run.coverage).map((coverage) => coverage.candidateGaps
      ? { ...coverage, candidateGaps: coverage.candidateGaps.filter(({ repo }) => isPublic(repo)) }
      : coverage),
  };
  const publicRequest = hiddenPath || hiddenRepo ? redactStringValues(request, redactWithheldText) : request;
  const filtered = {
    ...run, ...derived, ...publicRequest, candidates, observations, probeOutcomes, budgetLedger, warnings,
    scoredCandidates: publicEntries(run.scoredCandidates).map((scored) => ({
      ...scored,
      positiveSignals: filterSignals(scored.positiveSignals, scored.repo),
      negativeSignals: filterSignals(scored.negativeSignals, scored.repo),
    })),
    selectedRepos: projectedSelection?.selectedRepos ?? keep(run.selectedRepos, isPublic),
    candidateStates: projectedSelection?.candidateStates ?? publicEntries(run.candidateStates),
    explanations: publicEntries(run.explanations),
    explanationResults: keep(run.explanationResults, (entry) =>
      isPublic(entry.repo) && (entry.status === "failed" ? !containsWithheldDetail(entry.error) : isPublic(entry.explanation.repo))),
  };
  if (withheld > 0) warnings.push(`${withheld} items withheld: repository not confirmed public.`);
  return filtered;
}

function pathScopeParts(path: string): string[] {
  const parts = path.split("/");
  return [path, parts[parts.length - 1]!, ...parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"))];
}

function reportCodeSearchQuota(
  readSnapshot: FindQuotaHooks["quotaSnapshot"],
  now: number,
  deadlineAt: number,
  omitUnobservedFull: boolean,
): void {
  let snapshot: QuotaSnapshot | undefined;
  try {
    snapshot = readSnapshot?.();
  } catch {
    // A failed quota read must not prevent the run.
    return;
  }
  if (snapshot?.resource !== "code_search" || !Number.isFinite(snapshot.remaining) || !Number.isFinite(snapshot.limit)) return;
  const { remaining, limit, resetsAt } = snapshot;
  if (omitUnobservedFull && remaining === limit && resetsAt === undefined) return;
  let line = `[research-orchestrator] quota: code_search ${remaining}/${limit} remaining`;
  if (resetsAt !== undefined && Number.isFinite(resetsAt)) {
    line += `, resets in ${Math.ceil(Math.max(0, resetsAt - now) / 1_000)}s`;
    if (resetsAt > deadlineAt) line += "; reset is after this run's deadline — stagger parallel runs (≤2 live runs per GitHub identity)";
  }
  process.stderr.write(`${line}\n`);
}

const SOURCE_REF_PREFIX_RE = /^\s*source reference\s*:\s*([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\s*:/i;

function isValidRepoSlug(repo: string): boolean {
  const [owner, name, extra] = repo.split("/");
  return Boolean(
    owner && /^[\w-]+$/.test(owner) &&
    name && /^[\w.-]+$/.test(name) && !/^\.{1,2}$/.test(name) &&
    extra === undefined,
  );
}

function referencedRepos(run: ResearchRunV2): string[] {
  const unique = new Map<string, string>();
  const add = (repo: string | undefined) => {
    if (!repo) return;
    const key = repo.toLowerCase();
    if (!unique.has(key)) unique.set(key, repo);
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
  for (const probe of run.compiledProbes ?? []) {
    for (const { name, value } of probe.codeScope?.qualifiers ?? []) {
      if (name === "repo" && isValidRepoSlug(value)) add(value);
    }
  }
  for (const anchor of runAnchors(run)) add(anchor.repo);
  for (const entry of run.candidateStates) add(entry.repo);
  for (const coverage of run.coverage) for (const gap of coverage.candidateGaps ?? []) add(gap.repo);
  for (const probe of run.probeOutcomes ?? []) {
    for (const id of probe.resultIds) add(id.split(":", 1)[0]);
  }
  for (const repo of Object.keys(run.budgetLedger?.consumed.fileReadsByRepo ?? {})) add(repo);
  for (const entry of run.budgetLedger?.exhaustion?.repositories ?? []) add(entry.repo);
  for (const entry of run.budgetLedger?.exhaustion?.referencedFiles ?? []) add(entry.repo);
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
