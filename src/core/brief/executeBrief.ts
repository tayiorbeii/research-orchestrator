import type { EvidenceProvider, FileEvidence, FileReadRequest, NormalizedSearchResult, RepoSearchResult } from "../ports/EvidenceProvider.js";
import { LEGACY_MIGRATED_PROVIDER, LocalQuotaRefusal, type FindQuotaHooks, type LegacyProviderTagged, type RepoVisibilityState } from "../ports/ResearchRuntime.js";
import { randomUUID } from "node:crypto";
import { candidateShell } from "../ports/EvidenceProvider.js";
import type { ResearchBrief, BriefFact } from "../../schemas/researchBrief.js";
import type { ResearchRunV2 } from "../../schemas/researchRun.js";
import type { BudgetLedger, CompileFailure, ProbeOutcome, SearchProbeV2 } from "../../schemas/searchProbeV2.js";
import type { CandidateRepo, ScoredCandidate } from "../../schemas/index.js";
import { collectEvidence } from "../collectEvidence.js";
import { assessBriefClaims } from "../assessment/claimLedger.js";
import { RESEARCH_RUN_V2_EVIDENCE_POLICY_VERSION } from "../evidencePolicy.js";
import { ResearchError } from "../errors.js";
import {
  codeSearchFailureReceipt, codeSearchPresentation, MalformedCodeSearchResponse,
  renderCodeSearchScope, safeSearchCount, searchReceipt,
} from "../ports/searchCodeReceipt.js";
import { compileProbes } from "./compileProbes.js";
import { draftBriefFromGoal } from "./draftBriefFromGoal.js";
import { briefFeatureSpec, legacyFeatureKey, proofTargetsFromBrief } from "./proofTargets.js";
import { validateBrief } from "./validateBrief.js";
import { deriveBriefCoverage, factLabel, obligationSatisfied } from "../assessment/briefCoverage.js";
import {
  defaultManifestsForEcosystem,
  inferEcosystemsFromHints,
  inferEcosystemsFromPaths,
  isDependencyManifestPath,
  selectManifestPathsFromTree,
} from "../assessment/dependencyManifests.js";

export interface ExecuteBriefDeps {
  provider: EvidenceProvider;
  signal?: AbortSignal;
  slug?: string;
  now?: () => Date;
  deterministic?: boolean;
  deadlineAt?: number;
  registerBlockedCodeSearch?: FindQuotaHooks["registerBlockedCodeSearch"];
  maxCandidates?: number;
  maxReposToProve?: number;
  validateBrief?: typeof validateBrief;
  draftBriefFromGoal?: typeof draftBriefFromGoal;
  compileProbes?: typeof compileProbes;
  resumeLedger?: BudgetLedger;
  resumeRun?: ResearchRunV2;
  /** Keep the legacy goal adapter's broad discovery anchors. */
  collectGoalLeads?: boolean;
  parentRunId?: string;
  repoVisibility?: ReadonlyMap<string, RepoVisibilityState>;
}

function probeFailureKind(error: unknown): ProbeOutcome["failureKind"] {
  if (error instanceof MalformedCodeSearchResponse) return "malformed_response";
  if (error && typeof error === "object" && "code" in error) {
    if (error.code === "access_denied" || error.code === "rate_limited") return error.code;
  }
  return "transport_failure";
}

function refusedConnection(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = error.cause;
  return /\bconnection refused\b/i.test(error.message) ||
    (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ECONNREFUSED");
}

const BUDGET_GUARD_REASONS = new Set([
  "run deadline reached",
  "per-repository file-read budget exhausted",
  "file-read budget exhausted",
]);

const DEFAULT_TIME = "2026-06-30T00:00:00.000Z";
/** Bounds for budget reinvestment after the first proving pass. */
const REINVESTMENT_ROUNDS = 12;
const REINVESTMENT_ROUND_READS = 8;

/** Executes only validated, ready briefs. Seeds skip search while retaining reads and assessment. */
export async function executeBrief(input: ResearchBrief, deps: ExecuteBriefDeps): Promise<ResearchRunV2> {
  const { signal } = deps;
  signal?.throwIfAborted();
  const validate = deps.validateBrief ?? validateBrief;
  const brief = validate(input).brief;
  const resumeProvider = deps.resumeRun
    ? ((deps.resumeRun as LegacyProviderTagged)[LEGACY_MIGRATED_PROVIDER] ?? deps.resumeRun.providerName)
    : undefined;
  if (deps.resumeRun && (resumeProvider !== deps.provider.name || deps.resumeRun.evidencePolicyVersion !== RESEARCH_RUN_V2_EVIDENCE_POLICY_VERSION || deps.resumeRun.brief?.id !== brief.id)) {
    throw new Error(`Resume requires the same brief identity, provider, and evidence policy as its parent (${resumeProvider ?? "unknown"} → ${deps.provider.name}).`);
  }
  const key = runKey(brief, deps.slug);
  const now = deps.now ?? (() => new Date());
  const createdAt = deps.deterministic ? DEFAULT_TIME : now().toISOString();
  // Deadline checks always use the real clock; a deterministic run only
  // reports fixed timestamps and zero durations so its artifacts are stable.
  const elapsedSince = (started: number) => deps.deterministic ? 0 : Math.max(0, now().getTime() - started);
  const startedAt = now().getTime();
  const deadlineAt = deps.deadlineAt ?? startedAt + brief.budgets.deadlineMs;
  const ledger: BudgetLedger = {
    limits: { ...brief.budgets },
    consumed: deps.resumeLedger ? {
      ...deps.resumeLedger.consumed,
      fileReadsByRepo: { ...deps.resumeLedger.consumed.fileReadsByRepo },
    } : { queryUnits: 0, rpcCount: 0, unbudgetedMetadataCalls: 0, metadataCallBreakdown: {}, reconnaissanceReads: 0, fileReads: 0, fileReadsByRepo: {}, refinementRounds: 0, refinementProbes: 0 },
    startedAt: new Date(startedAt).toISOString(),
    deadlineAt: new Date(deadlineAt).toISOString(),
    cancelled: false,
  };
  const emptyRun = (status: "needs_input" | "inconclusive", reasons: string[]): ResearchRunV2 => ({
    schemaVersion: 2, evidencePolicyVersion: RESEARCH_RUN_V2_EVIDENCE_POLICY_VERSION,
    providerName: deps.provider.name,
    evidenceOrigin: deps.provider.name === "mock" ? "synthetic_mock" : "repository_observation",
    id: runId(key, now, deps.deterministic, deps.parentRunId), createdAt, goal: brief.goal,
    featureSpec: briefFeatureSpec(brief), probes: [], probesV2: [], compiledProbes: [], probeOutcomes: [], budgetLedger: ledger,
    brief, candidates: [], scoredCandidates: [], selectedRepos: [], explanations: [], artifacts: [], warnings: [],
    observations: [], assessments: [], coverage: brief.questions.map((question) => ({
      questionId: question.id, status: "not_attempted", supportedClaimIds: [], partialClaimIds: [], contradictedClaimIds: [],
      unsatisfiedObligations: question.obligations.flatMap((obligation) => obligation.facts.map(factLabel)),
      uninspectedCandidates: [], unavailableSources: [], suggestedNextActions: [],
    })),
    outcome: { status, reasons }, candidateStates: [], explanationResults: [],
    ...(deps.parentRunId ? { parentRunId: deps.parentRunId } : {}),
  });
  if (brief.readiness.status === "needs_input") {
    return emptyRun("needs_input", brief.readiness.reasons.map((reason) => reason.code));
  }

  const compiled = (deps.compileProbes ?? compileProbes)(brief, deps.provider.searchCapabilities(), ledger, { allowDegraded: true });
  Object.assign(ledger, compiled.ledger);
  const previous = deps.resumeRun;
  const previousCompleted = new Set((previous?.probeOutcomes ?? []).filter((outcome) => outcome.status !== "not_attempted").map((outcome) => outcome.probeId));
  const historyProbes = previous?.compiledProbes ?? [];
  const completedIdentities = new Set(historyProbes.filter(({ id }) => previousCompleted.has(id)).map(probeIdentity));
  const reusedProbeIds = new Set(compiled.probes.filter((probe) => completedIdentities.has(probeIdentity(probe))).map(({ id }) => id));
  const historyIds = new Set(historyProbes.map(({ id }) => id));
  const compiledFresh = compiled.probes.filter(({ id }) => !reusedProbeIds.has(id)).map((probe) => {
    if (!historyIds.has(probe.id)) return probe;
    let ordinal = 1;
    while (historyIds.has(`${probe.id}-resume-${ordinal}`)) ordinal += 1;
    const id = `${probe.id}-resume-${ordinal}`;
    for (const failure of compiled.failures) if (failure.probeId === probe.id) failure.probeId = id;
    return { ...probe, id };
  });
  if (reusedProbeIds.size) ledger.reserved = { queryUnits: Math.max(0, (ledger.reserved?.queryUnits ?? 0) - reusedProbeIds.size) };
  const firstByQuestion = new Set<string>();
  const firstPass: SearchProbeV2[] = [];
  const additionalPass: SearchProbeV2[] = [];
  for (const probe of compiledFresh) {
    const requiredIds = probe.questionIds.filter((id) => brief.questions.some((question) => question.id === id && question.required));
    if (requiredIds.some((id) => !firstByQuestion.has(id))) {
      firstPass.push(probe);
      for (const id of requiredIds) firstByQuestion.add(id);
    } else additionalPass.push(probe);
  }
  const scheduled: SearchProbeV2[] = [...firstPass];
  const outcomes: ProbeOutcome[] = [...(previous?.probeOutcomes ?? [])];
  const results: NormalizedSearchResult[] = [];
  // A degraded compile still yields a usable probe; its diagnostic is written
  // once the search passes finish, so it states what actually happened to it.
  const warnings = compiled.failures.map((failure) => failure.degraded ? "" : `Probe ${failure.questionId} could not compile: ${failure.reason}`);
  warnings.push(...seedPathWarnings(brief));

  const associations = new Map<string, Set<string>>();
  const paths = new Map<string, Set<string>>();
  const seedPaths = new Map<string, Set<string>>();
  const leadPaths = new Map<string, Set<string>>();
  const leadProbes = new Map<string, Set<string>>();
  const probeQuestions = new Map(historyProbes.map((probe) => [probe.id, probe.questionIds]));
  const repoNamesByKey = new Map<string, string>();
  const repoKey = (repo: string): string => {
    const key = repo.toLowerCase();
    const known = repoNamesByKey.get(key);
    if (known) return known;
    repoNamesByKey.set(key, repo);
    return repo;
  };
  const add = (map: Map<string, Set<string>>, repo: string, value: string) => {
    let entries = map.get(repo);
    if (!entries) map.set(repo, entries = new Set());
    entries.add(value);
  };
  for (const seed of brief.seeds) {
    const repo = repoKey(seed.repo);
    if (!associations.has(repo)) associations.set(repo, new Set());
    if (!seedPaths.has(repo)) seedPaths.set(repo, new Set());
    for (const path of seed.paths ?? expectedPaths(brief)) {
      add(paths, repo, path);
      add(seedPaths, repo, path);
    }
  }
  const candidates: CandidateRepo[] = [];
  const repoLanguages = new Map<string, string>();
  const getCandidate = async (inputRepo: string): Promise<CandidateRepo> => {
    const repo = repoKey(inputRepo);
    let candidate = candidates.find((item) => item.repo === repo);
    if (!candidate) {
      const described = await describeCandidate(repo, associations, [...(paths.get(repo) ?? [])], deps.provider, ledger, warnings, brief, repoLanguages);
      const canonical = repoNamesByKey.get(described.repo.toLowerCase());
      candidate = candidates.find((item) => item.repo === canonical);
      if (!candidate) {
        candidate = { ...described, repo };
        repoNamesByKey.set(described.repo.toLowerCase(), repo);
        candidates.push(candidate);
      } else {
        repoNamesByKey.set(repo.toLowerCase(), candidate.repo);
      }
    }
    // The ordinary pass can add search leads to a candidate read during a wait.
    candidate.discoveredBy = [...new Set([...candidate.discoveredBy, ...(associations.get(repo) ?? [])])];
    candidate.matchedPaths = [...new Set([...candidate.matchedPaths, ...(paths.get(repo) ?? [])])];
    if (repo !== candidate.repo) {
      for (const path of seedPaths.get(repo) ?? []) add(seedPaths, candidate.repo, path);
      for (const path of leadPaths.get(repo) ?? []) add(leadPaths, candidate.repo, path);
    }
    return candidate;
  };
  const observations = [] as Awaited<ReturnType<typeof collectEvidence>>["observations"];
  const anchors = [] as Awaited<ReturnType<typeof collectEvidence>>["anchors"];
  const readProvider = budgetedReadProvider(deps.provider, ledger, now);
  const targets = proofTargetsFromBrief(brief, { exactQuotations: !deps.collectGoalLeads });
  const readsLeft = () => ledger.limits.fileReads - ledger.consumed.fileReads;
  const unfiledDependencyQuestionIds = new Set(
    brief.questions
      .filter((question) => question.obligations.some((obligation) =>
        obligation.facts.some((fact) => fact.kind === "dependency" && !fact.file)))
      .map((question) => question.id),
  );
  const unscopedSeedRepos = new Set(
    brief.seeds.filter((seed) => !seed.paths).map((seed) => repoKey(seed.repo)),
  );
  const briefEcosystems = inferEcosystemsFromHints([
    ...(brief.ecosystems ?? []),
    ...(brief.languages ?? []),
  ]);
  const manifestDiscoveryAttempted = new Set<string>();
  const discoverDependencyManifests = async (
    candidate: CandidateRepo,
    currentPaths: readonly string[],
    options?: { ignoreExistingManifests?: boolean },
  ): Promise<string[]> => {
    if (manifestDiscoveryAttempted.has(candidate.repo)) return [];
    if (!brief.allowedSourceKinds.includes("repository_file")) return [];
    if (unfiledDependencyQuestionIds.size === 0) return [];
    const isUnscopedSeed = unscopedSeedRepos.has(candidate.repo);
    const hasUnfiledDepProbe = [...(associations.get(candidate.repo) ?? [])].some((probeId) =>
      (probeQuestions.get(probeId) ?? []).some((questionId) => unfiledDependencyQuestionIds.has(questionId)));
    if (!isUnscopedSeed && !hasUnfiledDepProbe) return [];

    if (!options?.ignoreExistingManifests && currentPaths.some(isDependencyManifestPath)) return [];

    manifestDiscoveryAttempted.add(candidate.repo);
    const excluded = new Set(currentPaths);

    const repoSignals = [
      ...inferEcosystemsFromHints([repoLanguages.get(candidate.repo)]),
      ...inferEcosystemsFromPaths(currentPaths),
    ];
    const repoEcosystems = repoSignals.length > 0 ? [...new Set(repoSignals)] : briefEcosystems;

    if (deps.provider.getRepoTree) {
      if (now().getTime() >= Date.parse(ledger.deadlineAt ?? createdAt)) {
        ledger.cancelled = true;
        return [];
      }
      try {
        ledger.consumed.rpcCount += 1;
        recordMetadataCall(ledger, "repoTree");
        const tree = await deps.provider.getRepoTree({
          repo: candidate.repo,
          ...(candidate.defaultBranch ? { ref: candidate.defaultBranch } : {}),
        });
        const maxPerRepo = 3;
        const selected = selectManifestPathsFromTree(
          tree.paths,
          repoEcosystems,
          maxPerRepo,
          excluded,
          { diversifyFromExcluded: options?.ignoreExistingManifests === true },
        );
        if (tree.truncated && selected.length < maxPerRepo && repoEcosystems.length > 0) {
          for (const candidateDefault of repoEcosystems.flatMap(defaultManifestsForEcosystem)) {
            if (selected.length >= maxPerRepo) break;
            if (!excluded.has(candidateDefault) && !selected.includes(candidateDefault)) {
              selected.push(candidateDefault);
            }
          }
        }
        return selected;
      } catch {
        // Fall back to ecosystem defaults only when tree discovery fails.
      }
    }

    if (repoEcosystems.length > 0) {
      return [...new Set(repoEcosystems.flatMap(defaultManifestsForEcosystem))].filter((path) => !excluded.has(path));
    }
    return [];
  };
  const recordUntouched = (repo: string, untouched: Awaited<ReturnType<typeof collectEvidence>>["untouched"]) => {
    for (const item of untouched) {
      const receipt = ledger.exhaustion ?? { questions: [], repositories: [], referencedFiles: [] };
      if (!receipt.referencedFiles.some((file) => file.repo === repo && file.path === item.path)) receipt.referencedFiles.push({ repo, path: item.path, reason: item.reason });
      ledger.exhaustion = receipt;
    }
  };
  const observed = () => new Set(observations.map((observation) => `${observation.repo}:${observation.path}`));


  const recordManifestOrigin = (repo: string, discovered: readonly string[]) => {
    for (const path of discovered) {
      if (unscopedSeedRepos.has(repo)) add(seedPaths, repo, path);
      else if (leadPaths.has(repo)) add(leadPaths, repo, path);
    }
  };

  const materialize = async (candidate: CandidateRepo, selected?: string[]): Promise<number> => {
    signal?.throwIfAborted();
    const prior = observations.filter(({ repo }) => repo === candidate.repo);
    const alreadyRead = new Set(prior.map(({ path }) => path));
    const readPaths = (selected ?? candidate.matchedPaths).filter((path) => !alreadyRead.has(path));
    if (readPaths.length === 0) return 0;
    const collected = await collectEvidence(readProvider, targets, candidate, deps.deterministic ? () => new Date(DEFAULT_TIME) : now, {
      allowedSourceKinds: brief.allowedSourceKinds, repoVisibility: deps.repoVisibility,
      ...((selected || prior.length) ? { paths: readPaths } : {}),
      observationOffset: lastSequence(prior),
      anchorOffset: lastSequence([
        ...anchors.filter(({ repo }) => repo === candidate.repo),
        ...prior.flatMap(({ anchor }) => anchor ? [anchor] : []),
      ]),
      getReadOrigin: (path) => seedPaths.get(candidate.repo)?.has(path) ? "direct_seed"
        : leadPaths.get(candidate.repo)?.has(path) ? "search_lead" : undefined,
    });
    signal?.throwIfAborted();
    const fresh = collected.observations.filter(({ path }) => !alreadyRead.has(path));
    for (const observation of fresh) {
      if (BUDGET_GUARD_REASONS.has(observation.truncationNotice ?? "")) delete observation.readOrigin;
    }
    observations.push(...fresh);
    anchors.push(...collected.anchors.filter(({ path }) => !alreadyRead.has(path)));
    warnings.push(...collected.warnings);
    recordUntouched(candidate.repo, collected.untouched);
    return fresh.length;
  };
  const materializeSeeds = async () => {
    const cap = Math.min(deps.maxCandidates ?? 25, deps.maxReposToProve ?? Infinity);
    for (const repo of [...seedPaths.keys()].slice(0, cap)) {
      signal?.throwIfAborted();
      if (readsLeft() <= 0 || now().getTime() >= deadlineAt) break;
      const candidate = await getCandidate(repo);
      const discovered = await discoverDependencyManifests(candidate, candidate.matchedPaths);
      for (const path of discovered) add(seedPaths, candidate.repo, path);
      candidate.matchedPaths = [...new Set([...discovered, ...candidate.matchedPaths])];
      if (now().getTime() >= deadlineAt) break;
      await materialize(candidate);
    }
  };

  const attemptProbe = async (probe: SearchProbeV2, refinement = false): Promise<boolean> => {
    signal?.throwIfAborted();
    const started = now().getTime();
    if (!refinement && (ledger.reserved?.queryUnits ?? 0) > 0) ledger.reserved = { queryUnits: ledger.reserved!.queryUnits - 1 };
    const remaining = ledger.limits.queryUnits - ledger.consumed.queryUnits;
    if (remaining <= 0 || started >= deadlineAt) {
      const reason = remaining <= 0 ? "query budget exhausted" : "deadline exceeded";
      if (reason === "deadline exceeded") ledger.cancelled = true;
      outcomes.push({ probeId: probe.id, status: "not_attempted", resultIds: [], queryUnits: 0, requestCount: 0, reason, predecessorProbeIds: probe.predecessorProbeIds });
      return false;
    }
    const charge = (queryUnits: number, requestCount: number) => {
      ledger.consumed.queryUnits += queryUnits;
      ledger.consumed.rpcCount += requestCount;
      if (refinement) ledger.consumed.refinementProbes += queryUnits;
    };
    const isCode = probe.providerArgs.endpoint !== "repoSearch" && probe.providerArgs.endpoint !== "issueSearch";
    try {
      let found: NormalizedSearchResult[];
      let receipt;
      if (probe.providerArgs.endpoint === "repoSearch") {
        const repos: RepoSearchResult[] = await deps.provider.searchRepos({ query: probe.providerQuery });
        found = repos.map((repo) => ({ repo: repo.repo, path: typeof probe.providerArgs.path === "string" ? probe.providerArgs.path : "README.md", probeId: probe.id, snippet: repo.description, raw: repo }));
      } else if (probe.providerArgs.endpoint === "issueSearch") {
        if (!deps.provider.searchIssues) throw new Error("source_access_unavailable: provider does not implement issue search; no absence claim was made.");
        const issues = await deps.provider.searchIssues({ query: probe.providerQuery, maxResults: 10 });
        found = issues.map((issue) => ({ repo: issue.repo, path: `issues/${issue.number}`, probeId: probe.id, snippet: `${issue.title} ${issue.body}`.slice(0, 200) }));
      } else {
        const raw = await deps.provider.searchCode([{
          ...toLegacyProbe(probe),
          expectedSignals: brief.vocabulary.filter((term) => probe.termIds.includes(term.id)).map(({ text }) => text),
        }]);
        receipt = searchReceipt(raw, probe.id);
        found = raw.map((result) => ({ ...result, probeId: probe.id }));
      }
      signal?.throwIfAborted();
      const requestCount = receipt?.requestCount ?? 1;
      charge(1, requestCount);
      results.push(...found);
      const resultIds = found.map((result) => `${result.repo}:${result.path}`);
      outcomes.push({
        probeId: probe.id, status: "succeeded", ...codeSearchPresentation(receipt, found.length, found.some(({ truncated }) => truncated)),
        ...(receipt ? { searchReceipt: receipt } : {}), resultIds, queryUnits: 1, requestCount, durationMs: elapsedSince(started),
        predecessorProbeIds: probe.predecessorProbeIds,
      });
      return true;
    } catch (error) {
      signal?.throwIfAborted();
      const local = error instanceof LocalQuotaRefusal;
      const units = local ? 0 : 1;
      const failureKind = probeFailureKind(error);
      const receipt = local ? {
        requestCount: 0,
        ...(safeSearchCount(error.resetsAt) ? { resetsAt: error.resetsAt } : {}),
        ...(safeSearchCount(error.retryAfterMs) ? { retryAfterMs: error.retryAfterMs } : {}),
      } : codeSearchFailureReceipt(error);
      charge(units, units);
      const reason = local ? "Search quota was unavailable before transport."
        : failureKind === "rate_limited" ? "GitHub rate limited the request."
        : failureKind === "malformed_response" ? "GitHub returned a malformed code-search response."
        : failureKind === "access_denied" ? "The provider denied the request."
        : refusedConnection(error) ? "Provider connection refused."
        : "The provider request could not be completed.";
      outcomes.push({
        probeId: probe.id, status: local ? "not_attempted" : "failed", failureKind, reason, resultIds: [],
        errorClass: local ? "LocalQuotaRefusal" : error instanceof MalformedCodeSearchResponse ? "MalformedCodeSearchResponse"
          : error instanceof ResearchError ? "ResearchError" : "Error",
        queryUnits: units, requestCount: units, durationMs: elapsedSince(started),
        ...(isCode && receipt ? { searchReceipt: receipt } : {}), predecessorProbeIds: probe.predecessorProbeIds,
      });
      warnings.push(`Probe ${probe.id} ${local ? "skipped" : "failed"}: ${reason}`);
      return !local;
    }
  };
  const leadCoverage = new Map<string, number>();
  const unregister = seedPaths.size > 0 ? deps.registerBlockedCodeSearch?.(materializeSeeds) : undefined;
  try {
    for (const probe of firstPass) await attemptProbe(probe);
    for (const outcome of outcomes) {
      const linked = [...historyProbes, ...scheduled].find((probe) => probe.id === outcome.probeId);
      for (const questionId of linked?.questionIds ?? []) leadCoverage.set(questionId, (leadCoverage.get(questionId) ?? 0) + outcome.resultIds.length);
    }
    additionalPass.sort((left, right) => {
      const score = (probe: SearchProbeV2) => probe.questionIds.reduce((sum, questionId) => sum + (leadCoverage.get(questionId) ?? 0), 0);
      return score(left) - score(right);
    });
    for (const probe of additionalPass) {
      scheduled.push(probe);
      await attemptProbe(probe);
    }

    if (ledger.limits.refinementRounds > ledger.consumed.refinementRounds && ledger.limits.refinementProbes > ledger.consumed.refinementProbes) {
      const knownQueries = new Set([...historyProbes, ...scheduled].map(searchIdentity));
      let chargedRound = false;
      for (const outcome of [...outcomes]) {
        if (ledger.consumed.queryUnits >= ledger.limits.queryUnits || now().getTime() >= deadlineAt ||
          ledger.consumed.refinementProbes >= ledger.limits.refinementProbes) break;
        if (outcome.status !== "succeeded" || outcome.resultClass !== "empty" || outcome.searchReceipt?.complete !== true ||
          outcome.searchReceipt.rawCount !== 0 || outcome.searchReceipt.visibilityLimited) continue;
        const original = [...historyProbes, ...scheduled].find(({ id }) => id === outcome.probeId);
        if (!original?.codeScope || original.refinementReason) continue;
        const { exactPath, ...originalScope } = original.codeScope;
        // Only a repo-scoped exact search may fall back to discovery elsewhere
        // in that repo. Exact proof still requires the original fact path.
        if (exactPath && !originalScope.qualifiers.some(({ name }) => name === "repo")) continue;
        const removable = exactPath ? ["path", "filename"]
          : originalScope.qualifiers.some(({ name }) => name === "language") ? ["language"]
          : originalScope.qualifiers.some(({ name }) => name === "filename") ? [] : ["path"];
        const qualifiers = originalScope.qualifiers.filter(({ name }) => !removable.includes(name));
        if (qualifiers.length === originalScope.qualifiers.length) continue;
        const codeScope = { ...originalScope, qualifiers };
        const providerQuery = renderCodeSearchScope(codeScope);
        const providerArgs: Record<string, unknown> = { ...original.providerArgs, query: providerQuery };
        for (const name of removable) delete providerArgs[name];
        const probe: SearchProbeV2 = {
          ...original, id: `${original.id}-refine-1`, providerQuery, providerArgs, codeScope,
          rationale: `One bounded broadening after a complete empty result for question ${original.questionIds.join(", ")}.`,
          predecessorProbeIds: [original.id], refinementReason: "empty_scoped_result",
        };
        if (knownQueries.has(searchIdentity(probe))) continue;
        knownQueries.add(searchIdentity(probe));
        scheduled.push(probe);
        if (await attemptProbe(probe, true) && !chargedRound) {
          chargedRound = true;
          ledger.consumed.refinementRounds += 1;
        }
      }
    }
  } finally {
    unregister?.();
  }
  if (now().getTime() >= Date.parse(ledger.deadlineAt ?? createdAt)) ledger.cancelled = true;
  compiled.failures.forEach((failure, index) => {
    if (failure.degraded) warnings[index] = degradedProbeWarning(failure, outcomes, reusedProbeIds);
  });

  // Completed leads can authorize a fresh read on resume.
  for (const candidate of previous?.candidates ?? []) {
    const repo = repoKey(candidate.repo);
    for (const probeId of candidate.discoveredBy) add(associations, repo, probeId);
    for (const path of candidate.matchedPaths) add(paths, repo, path);
    if (!associations.has(repo)) associations.set(repo, new Set());
  }
  for (const observation of previous?.observations ?? []) {
    if (observation.kind !== "repository_file" || !observation.repo || !observation.path ||
      (observation.readStatus !== "complete" && observation.readStatus !== "partial")) continue;
    const repo = repoKey(observation.repo);
    if (observation.readOrigin === "search_lead") add(leadPaths, repo, observation.path);
    if (observation.readOrigin === "direct_seed" && seedPaths.has(repo)) add(seedPaths, repo, observation.path);
  }
  for (const outcome of previous?.probeOutcomes ?? []) {
    if (outcome.status !== "succeeded") continue;
    for (const id of outcome.resultIds) {
      const split = id.indexOf(":");
      if (split <= 0) continue;
      const repo = repoKey(id.slice(0, split));
      add(leadPaths, repo, id.slice(split + 1));
      add(leadProbes, repo, outcome.probeId);
      add(associations, repo, outcome.probeId);
    }
  }
  for (const result of results) {
    const repo = repoKey(result.repo);
    add(associations, repo, result.probeId);
    add(paths, repo, result.path);
    add(leadPaths, repo, result.path);
    add(leadProbes, repo, result.probeId);
    result.repo = repo;
  }
  for (const probe of [...historyProbes, ...scheduled]) probeQuestions.set(probe.id, probe.questionIds);
  // A code-search hit shows where a term is mentioned, not where a fact is
  // declared: a search for a package name lands on docs and scripts, never on
  // the manifest that proves the dependency. Add each matched question's
  // declaration files (dependency manifests, explicitly named config/workflow
  // files) to the repository's read set.
  const declarationFiles = new Map(brief.questions.map((question) => [question.id, declarationPaths(question)]));
  for (const [repo, probeIds] of associations) {
    const repoPaths = paths.get(repo) ?? (paths.set(repo, new Set()), paths.get(repo)!);
    for (const probeId of probeIds) {
      for (const questionId of probeQuestions.get(probeId) ?? []) {
        for (const path of declarationFiles.get(questionId) ?? []) {
          repoPaths.add(path);
          if (leadProbes.get(repo)?.has(probeId)) add(leadPaths, repo, path);
        }
      }
    }
  }
  const repoNames = selectCandidateRepos({
    associations,
    probeQuestions,
    // Weakest-covered question first, so its scarce leads are read first.
    questionOrder: brief.questions.map((question, index) => ({ id: question.id, index, leads: leadCoverage.get(question.id) ?? 0 }))
      .sort((left, right) => left.leads - right.leads || left.index - right.index).map((entry) => entry.id),
    seeds: [...seedPaths.keys()],
    limit: deps.maxCandidates ?? 25,
  });
  for (const repo of repoNames) {
    signal?.throwIfAborted();
    if (now().getTime() >= deadlineAt) {
      ledger.cancelled = true;
      break;
    }
    await getCandidate(repo);
  }
  for (const [index, candidate] of candidates.entries()) {
    signal?.throwIfAborted();
    if (index >= (deps.maxReposToProve ?? candidates.length)) continue;
    if (readsLeft() > 0 && !ledger.cancelled && now().getTime() < Date.parse(ledger.deadlineAt ?? createdAt)) {
      const discovered = await discoverDependencyManifests(candidate, candidate.matchedPaths);
      const fresh = discovered.filter((path) => !candidate.matchedPaths.includes(path));
      if (fresh.length > 0) candidate.matchedPaths.unshift(...fresh);
      recordManifestOrigin(candidate.repo, fresh);
    }
    await materialize(candidate);
  }

  const assess = () => {
    const allowedObservations = observations.filter((observation) => brief.allowedSourceKinds.includes(observation.kind));
    const assessments = assessBriefClaims(brief, candidates.map((candidate) => candidate.repo), allowedObservations);
    const derived = deriveBriefCoverage({
      brief, candidateRepos: candidates.map((candidate) => candidate.repo), observations, assessments,
      probes: [...historyProbes, ...scheduled], probeOutcomes: outcomes, providerName: deps.provider.name,
    });
    return { assessments, ...derived };
  };
  let { assessments, coverage, outcome } = assess();

  // If a pathless dependency question stays unsatisfied after reading a manifest
  // from search hits (e.g. a matched package.json in a Python/polyglot repo),
  // run bounded tree discovery on those unattempted candidates before moving on.
  const runCrossEcosystemDiscovery = async (
    pool: readonly CandidateRepo[],
    maxIndex?: number,
  ): Promise<number> => {
    const unresolvedPathlessDepIds = new Set(
      coverage
        .filter((item) => item.status !== "satisfied" && unfiledDependencyQuestionIds.has(item.questionId))
        .map((item) => item.questionId),
    );
    if (
      unresolvedPathlessDepIds.size === 0 ||
      readsLeft() <= 0 ||
      ledger.cancelled ||
      now().getTime() >= Date.parse(ledger.deadlineAt ?? createdAt)
    ) {
      return 0;
    }
    let crossEcoReads = 0;
    const seenNow = observed();
    for (const [index, candidate] of pool.entries()) {
      signal?.throwIfAborted();
      if (maxIndex !== undefined && index >= maxIndex) continue;
      if (manifestDiscoveryAttempted.has(candidate.repo)) continue;
      if (readsLeft() <= 0 || ledger.cancelled || now().getTime() >= Date.parse(ledger.deadlineAt ?? createdAt)) break;
      const isUnscopedSeed = unscopedSeedRepos.has(candidate.repo);
      const hasPendingDepProbe = [...(associations.get(candidate.repo) ?? [])].some((probeId) =>
        (probeQuestions.get(probeId) ?? []).some((questionId) => unresolvedPathlessDepIds.has(questionId)));
      if (!isUnscopedSeed && !hasPendingDepProbe) continue;

      const knownPaths = [...new Set([
        ...candidate.matchedPaths,
        ...observations.flatMap((obs) => (obs.repo === candidate.repo && obs.path ? [obs.path] : [])),
      ])];
      const discovered = (
        await discoverDependencyManifests(candidate, knownPaths, { ignoreExistingManifests: true })
      ).filter((path) => !seenNow.has(`${candidate.repo}:${path}`));
      if (discovered.length === 0) continue;

      for (const path of discovered) {
        seenNow.add(`${candidate.repo}:${path}`);
        if (!candidate.matchedPaths.includes(path)) candidate.matchedPaths.push(path);
      }
      recordManifestOrigin(candidate.repo, discovered);
      crossEcoReads += await materialize(candidate, discovered);
    }
    if (crossEcoReads > 0) {
      ({ assessments, coverage, outcome } = assess());
    }
    return crossEcoReads;
  };
  await runCrossEcosystemDiscovery(candidates, deps.maxReposToProve ?? candidates.length);

  // Reinvest what the first pass left: while required questions stay
  // unresolved and read budget remains, read the search hits those
  // questions' probes returned but nobody opened — on known candidates first,
  // then on hit repositories beyond the candidate cap — and reassess.
  const unresolvedRequired = () => coverage.filter((item) => item.status !== "satisfied" && brief.questions.find((question) => question.id === item.questionId)?.required).map((item) => item.questionId);
  const questionOfProbe = (probeId: string) => probeQuestions.get(probeId) ?? [];
  const promotionCap = deps.maxReposToProve === undefined ? (deps.maxCandidates ?? 25) : 0;
  let promoted = 0;
  for (let round = 1; round <= REINVESTMENT_ROUNDS; round += 1) {
    signal?.throwIfAborted();
    const pending = unresolvedRequired();
    if (pending.length === 0 || readsLeft() <= 0 || ledger.cancelled || now().getTime() >= Date.parse(ledger.deadlineAt ?? createdAt)) break;
    const seen = observed();
    const known = new Set(candidates.map((candidate) => candidate.repo));
    // Unread hits per unresolved question, weakest question first, in result order.
    const byQuestion = new Map(pending.map((questionId) => [questionId, [] as NormalizedSearchResult[]]));
    for (const result of results) {
      if (seen.has(`${result.repo}:${result.path}`)) continue;
      for (const questionId of questionOfProbe(result.probeId)) byQuestion.get(questionId)?.push(result);
    }
    const queue: NormalizedSearchResult[] = [];
    const pick = (keep: (result: NormalizedSearchResult) => boolean) => {
      const lists = [...byQuestion.values()].map((list) => list.filter(keep));
      for (let index = 0; queue.length < REINVESTMENT_ROUND_READS && lists.some((list) => index < list.length); index += 1) {
        for (const list of lists) {
          const next = list[index];
          if (next && queue.length < REINVESTMENT_ROUND_READS && !queue.some((item) => item.repo === next.repo && item.path === next.path)) queue.push(next);
        }
      }
    };
    pick((result) => known.has(result.repo));
    if (queue.length === 0 && promoted < promotionCap) pick((result) => !known.has(result.repo));
    if (queue.length === 0) break;
    const byRepo = new Map<string, string[]>();
    for (const item of queue) byRepo.set(item.repo, [...(byRepo.get(item.repo) ?? []), item.path]);
    let readsThisRound = 0;
    const touchedThisRound: CandidateRepo[] = [];
    for (const [repo, paths] of byRepo) {
      if (readsLeft() <= 0 || now().getTime() >= Date.parse(ledger.deadlineAt ?? createdAt)) break;
      let candidate = candidates.find((item) => item.repo === repo);
      if (!candidate) {
        if (promoted >= promotionCap) continue;
        promoted += 1;
        candidate = await getCandidate(repo);
      }
      touchedThisRound.push(candidate);
      const discovered = (await discoverDependencyManifests(candidate, [...new Set([...candidate.matchedPaths, ...paths])]))
        .filter((path) => !seen.has(`${repo}:${path}`));
      for (const path of discovered) {
        if (!candidate.matchedPaths.includes(path)) candidate.matchedPaths.push(path);
      }
      recordManifestOrigin(candidate.repo, discovered);
      const readPaths = [...new Set([...discovered, ...paths])];
      readsThisRound += await materialize(candidate, readPaths);
    }
    if (readsThisRound === 0) break;
    warnings.push(`reinvested budget: round ${round} read ${readsThisRound} unread search hit(s) for unresolved question(s) ${pending.join(", ")}.`);
    ({ assessments, coverage, outcome } = assess());
    await runCrossEcosystemDiscovery(touchedThisRound);
  }
  for (const candidate of candidates) {
    const repoAnchors = anchors.filter((anchor) => anchor.repo === candidate.repo);
    if (repoAnchors.length) candidate.candidateSignals.push({ key: "source_observation", label: `${repoAnchors.length} source anchor(s) collected for assessment.`, source: "file", confidence: 0.5, evidence: repoAnchors });
  }
  const featureSpec = briefFeatureSpec(brief);
  // Brief runs carry no legacy candidate scores: the claim ledger and
  // coverage say what each repository established, and the report renders that.
  const scoredCandidates: ScoredCandidate[] = [];
  // A repository is selected when the engine supported at least one of its claims.
  const selectedRepos = candidates.map((candidate) => candidate.repo)
    .filter((repo) => assessments.some((assessment) => assessment.subject.repo === repo && assessment.status === "supported" && assessment.assessorOrigin === "engine"));
  const candidateStates = candidates.map((candidate) => {
    const inspected = observations.some((observation) => observation.repo === candidate.repo);
    const eligible = brief.questions.filter((question) => question.required).every((question) => question.obligations.every((obligation, obligationIndex) => obligationSatisfied(question.id, obligation, obligationIndex, [candidate.repo], assessments)));
    return { repo: candidate.repo, state: eligible ? "eligible" as const : inspected ? "ineligible" as const : "uninspected" as const, ...(brief.seeds.some((seed) => seed.repo === candidate.repo) ? { reason: `Caller supplied seed (${brief.seeds.find((seed) => seed.repo === candidate.repo)!.origin}); no proof credit without source assessment.` } : {}) };
  });
  ledger.elapsedMs = (deps.resumeLedger?.elapsedMs ?? 0) + (deps.deterministic ? 0 : Math.max(0, now().getTime() - Date.parse(ledger.startedAt ?? createdAt)));
  if (deps.deterministic) {
    ledger.startedAt = DEFAULT_TIME;
    ledger.deadlineAt = new Date(Date.parse(DEFAULT_TIME) + brief.budgets.deadlineMs).toISOString();
  }
  const untouchedQuestions = coverage.filter((item) => brief.questions.find((question) => question.id === item.questionId)?.required && item.status !== "satisfied").map((item) => ({ questionId: item.questionId, reason: item.status === "not_attempted" ? "No probe or source read was attempted." : "The question was attempted but remains unresolved." }));
  const untouchedRepos = candidates.filter((candidate) => {
    const repoObservations = observations.filter((observation) => observation.repo === candidate.repo);
    return repoObservations.length === 0 || repoObservations.every((observation) =>
      observation.readStatus === "unavailable" && BUDGET_GUARD_REASONS.has(observation.truncationNotice ?? ""));
  }).map((candidate) => ({ repo: candidate.repo, reason: ledger.consumed.fileReads >= ledger.limits.fileReads ? "file-read budget exhausted" : ledger.cancelled ? "run deadline reached" : "repository was not inspected within the candidate/proof cap" }));
  const referencedFiles = (ledger.exhaustion?.referencedFiles ?? []);
  if (untouchedQuestions.length || untouchedRepos.length || referencedFiles.length) ledger.exhaustion = { questions: untouchedQuestions, repositories: untouchedRepos, referencedFiles };
  const allProbes = [...historyProbes, ...scheduled];
  const legacyProbes = allProbes.map(toLegacyProbe);
  return {
    schemaVersion: 2, evidencePolicyVersion: RESEARCH_RUN_V2_EVIDENCE_POLICY_VERSION,
    providerName: deps.provider.name,
    evidenceOrigin: deps.provider.name === "mock" ? "synthetic_mock" : "repository_observation",
    id: runId(key, now, deps.deterministic, deps.parentRunId), createdAt, goal: brief.goal, featureSpec,
    probes: legacyProbes, probesV2: allProbes, compiledProbes: allProbes, probeOutcomes: outcomes, budgetLedger: ledger, brief,
    candidates, scoredCandidates, selectedRepos, explanations: [], artifacts: [],
    warnings: [...new Set(warnings)], observations, assessments, coverage, outcome, candidateStates, explanationResults: [],
    ...(deps.parentRunId ? { parentRunId: deps.parentRunId } : {}),
  };
}

export const RUN_SLUG_ERROR = "Slug must contain at least one letter (a-z) or digit (0-9) after sanitizing.";

export function sanitizeRunKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^[-_]+/, "").slice(0, 80).replace(/[-_]+$/, "");
}

function runKey(brief: ResearchBrief, slug?: string): string {
  if (slug !== undefined) {
    const key = sanitizeRunKey(slug);
    if (!key) throw new ResearchError("invalid_request", RUN_SLUG_ERROR);
    return key;
  }
  const briefKey = brief.id.startsWith("goal-") ? "" : sanitizeRunKey(brief.id);
  return briefKey || sanitizeRunKey(legacyRunKey(brief)) || "brief";
}

function legacyRunKey(brief: ResearchBrief): string {
  return legacyFeatureKey(brief)?.replace(/-/g, "_") ?? brief.id;
}


/**
 * Choose which discovered repositories become candidates. Seeds come first,
 * then repositories that matched the most distinct questions, then a
 * round-robin across questions in `questionOrder` (the caller passes the
 * weakest-covered question first), each in search-result order.
 * Without the round-robin, one broad search (a popular package name) filled
 * every candidate slot and the other questions' leads were never read.
 */
export function selectCandidateRepos(input: {
  associations: ReadonlyMap<string, ReadonlySet<string>>;
  probeQuestions: ReadonlyMap<string, readonly string[]>;
  questionOrder: readonly string[];
  seeds: readonly string[];
  limit: number;
}): string[] {
  const questionsOf = (repo: string) => new Set([...(input.associations.get(repo) ?? [])].flatMap((probeId) => input.probeQuestions.get(probeId) ?? []));
  const discovered = [...input.associations.keys()];
  const chosen: string[] = [];
  const take = (repo: string) => {
    if (chosen.length < input.limit && !chosen.includes(repo)) chosen.push(repo);
  };
  for (const seed of input.seeds) if (input.associations.has(seed)) take(seed);
  const multi = discovered
    .map((repo, index) => ({ repo, index, breadth: questionsOf(repo).size }))
    .filter((entry) => entry.breadth > 1)
    .sort((left, right) => right.breadth - left.breadth || left.index - right.index);
  for (const { repo } of multi) take(repo);
  const knownQuestions = [...input.questionOrder, ...new Set(discovered.flatMap((repo) => [...questionsOf(repo)]))].filter((id, index, all) => all.indexOf(id) === index);
  const queues = knownQuestions.map((questionId) => discovered.filter((repo) => questionsOf(repo).has(questionId)));
  const unlinked = discovered.filter((repo) => questionsOf(repo).size === 0);
  let progressed = true;
  while (chosen.length < input.limit && progressed) {
    progressed = false;
    for (const queue of queues) {
      while (queue.length && chosen.includes(queue[0]!)) queue.shift();
      const next = queue.shift();
      if (next) { take(next); progressed = true; }
    }
  }
  for (const repo of unlinked) take(repo);
  return chosen;
}

/** One metadata call turns a discovered repository into a candidate; failure keeps a bare shell. */
async function describeCandidate(
  repo: string,
  associations: ReadonlyMap<string, ReadonlySet<string>>,
  matchedPaths: string[],
  provider: EvidenceProvider,
  ledger: BudgetLedger,
  warnings: string[],
  brief: ResearchBrief,
  repoLanguages: Map<string, string>,
): Promise<CandidateRepo> {
  const discoveredBy = [...(associations.get(repo) ?? [])];
  try {
    ledger.consumed.rpcCount += 1;
    recordMetadataCall(ledger, "repoMetadata");
    const { language, ...candidateMetadata } = await provider.getRepoMetadata({ repo });
    if (language) repoLanguages.set(repo, language);
    const seed = brief.seeds.find((item) => item.repo === repo);
    return { ...candidateShell(repo), ...candidateMetadata, discoveredBy, matchedPaths, candidateSignals: [{ key: "brief_seed_or_probe", label: seed ? `Caller supplied seed (${seed.origin}); discovery bypassed.` : "Found by a compiled brief probe; this is a lead, not proof.", source: "search", confidence: 0.25 }] };
  } catch (error) {
    warnings.push(`Metadata read failed for ${repo}: ${error instanceof Error ? error.message : String(error)}`);
    const [owner = "unknown", name = repo] = repo.split("/");
    return { repo, owner, name, discoveredBy, matchedPaths, candidateSignals: [] };
  }
}

/** Files that declare a question's dependency/config/workflow facts. */
function declarationPaths(question: ResearchBrief["questions"][number]): string[] {
  const paths = question.obligations.flatMap((obligation) => obligation.facts.flatMap((fact) => {
    if (fact.kind === "dependency") return fact.file ? [fact.file] : [];
    if ((fact.kind === "config" || fact.kind === "workflow") && fact.file) return [fact.file];
    return [];
  }));
  return [...new Set(paths)];
}

/**
 * A seed without `paths` is opened at every path the facts name. Warn when that
 * leaves it at README.md (a pathless quotation) or tries one repository's file
 * on several repositories (several seeds, several fact paths).
 */
function seedPathWarnings(brief: ResearchBrief): string[] {
  const unscoped = brief.seeds.filter((seed) => !seed.paths);
  const pathless = brief.questions.filter((question) => question.obligations.some((obligation) =>
    obligation.facts.some((fact) => fact.kind === "quotation" && !fact.path)));
  const warnings = unscoped.flatMap((seed) => pathless.map((question) =>
    `Seed ${seed.repo} is only read at README.md for question ${question.id}: its quotation fact names no path, so none of the seed's source files is opened unless a search hit points to one. Add "path" to the fact, or "paths" to the seed, to read a specific file.`));
  const factPaths = [...new Set(brief.questions.flatMap((question) => question.obligations.flatMap((obligation) => obligation.facts.flatMap((fact) => {
    const named = fact.kind === "quotation" ? fact.path : fact.kind === "dependency" ? undefined : fact.file;
    return named ? [named] : [];
  }))))];
  if (unscoped.length > 1 && factPaths.length > 1) {
    warnings.push(`Fact paths are tried on every seed repository (${factPaths.join(", ")}): ${unscoped.map((seed) => seed.repo).join(", ")} each get all of them, so a path meant for one repository 404s on the others. Give each seed "paths" to read it at its own files.`);
  }
  return warnings;
}

function expectedPaths(brief: ResearchBrief): string[] {
  const paths = brief.questions.flatMap((question) => question.obligations.flatMap((obligation) => obligation.facts.flatMap((fact) => {
    if (fact.kind === "dependency") return fact.file ? [fact.file] : [];
    if (fact.kind === "config") return [fact.file ?? "README.md"];
    if (fact.kind === "workflow") return [fact.file ?? ".github/workflows/ci.yml"];
    return [fact.path ?? "README.md"];
  })));
  return [...new Set(paths)];
}


/** Collection can drop duplicate anchors or windows, leaving gaps in their counters. */
function lastSequence(entries: readonly { id: string }[]): number {
  return entries.reduce((last, { id }) => Math.max(last, Number(id.slice(id.lastIndexOf("_") + 1))), 0);
}

function searchIdentity(probe: SearchProbeV2): string {
  return JSON.stringify([probe.providerArgs.endpoint ?? "codeSearch", probe.providerQuery, probe.codeScope?.exactPath]);
}

function probeIdentity(probe: SearchProbeV2): string {
  return JSON.stringify([searchIdentity(probe), probe.codeScope, probe.questionIds]);
}

function toLegacyProbe(probe: SearchProbeV2) {
  return { id: probe.id, kind: probe.purpose === "source_location" ? "path_targeted" as const : "high_precision" as const, query: probe.providerQuery, rationale: probe.rationale, expectedSignals: [], ...(probe.codeScope ? { codeScope: probe.codeScope } : {}) };
}

/**
 * A degraded compile produced a usable probe that omits an unsupported
 * qualifier. Say what happened to that probe this run (ran, was skipped,
 * was reused, or never scheduled) instead of calling it a compile failure.
 */
function degradedProbeWarning(failure: CompileFailure, outcomes: ProbeOutcome[], reused: Set<string>): string {
  const label = failure.probeId ? `Probe ${failure.probeId} (question ${failure.questionId})` : `Probe for question ${failure.questionId}`;
  const outcome = failure.probeId ? outcomes.filter((item) => item.probeId === failure.probeId).at(-1) : undefined;
  const fate = !failure.probeId ? "compiled degraded"
    // Resumed outcomes carry the previous run's record; this run issued no search.
    : reused.has(failure.probeId) ? "compiled degraded and was reused from the previous run without a new search"
    : outcome?.status === "succeeded" || outcome?.status === "failed" ? `ran degraded (${outcome.status})`
    : outcome?.status === "not_attempted" ? `compiled degraded but was not attempted (${outcome.reason ?? "not attempted"})`
    : "compiled degraded but was not scheduled";
  return `${label} ${fate}: ${failure.reason}`;
}

function runId(key: string, now: () => Date, deterministic = false, parentRunId?: string): string {
  if (deterministic && !parentRunId) return `run_mock_${key}`;
  return `run_${deterministic ? "mock_" : ""}${key}_${now().getTime()}_${randomUUID().slice(0, 8)}`;
}

function budgetedReadProvider(provider: EvidenceProvider, ledger: BudgetLedger, now: () => Date): EvidenceProvider {
  const deadlineAt = Date.parse(ledger.deadlineAt ?? now().toISOString());
  // One resolution per repository and ref for the whole run: follow-up read
  // passes reuse the pinned SHA instead of paying another metadata call.
  const acceptedReads = new Map<string, FileEvidence>();
  const resolutions = new Map<string, Promise<Awaited<ReturnType<NonNullable<EvidenceProvider["resolveRevision"]>>>>>();
  return {
    name: provider.name,
    searchCapabilities: () => provider.searchCapabilities(),
    searchCode: (probes) => provider.searchCode(probes),
    searchRepos: (query) => provider.searchRepos(query),
    getRepoMetadata: (repo) => provider.getRepoMetadata(repo),
    ...(provider.resolveRevision ? { resolveRevision: (input: Parameters<NonNullable<EvidenceProvider["resolveRevision"]>>[0]) => {
      const key = JSON.stringify([input.repo.toLowerCase(), input.ref]);
      let pending = resolutions.get(key);
      if (!pending) {
        if (provider.name !== "mock") {
          ledger.consumed.rpcCount += 1;
          recordMetadataCall(ledger, "revisionResolution");
        }
        pending = provider.resolveRevision!(input);
        resolutions.set(key, pending);
      }
      return pending;
    } } : {}),
    getFile: async (input: FileReadRequest): Promise<FileEvidence> => {
      const key = JSON.stringify([input.repo.toLowerCase(), input.ref, input.path]);
      const accepted = acceptedReads.get(key);
      if (accepted) return accepted;
      const budgetRepo = Object.keys(ledger.consumed.fileReadsByRepo).find((repo) => repo.toLowerCase() === input.repo.toLowerCase()) ?? input.repo;
      const repoReads = ledger.consumed.fileReadsByRepo[budgetRepo] ?? 0;
      const deadline = now().getTime() >= deadlineAt;
      const blocked = deadline || ledger.consumed.fileReads >= ledger.limits.fileReads || repoReads >= ledger.limits.fileReadsPerRepo;
      if (blocked) {
        if (deadline) ledger.cancelled = true;
        const reason = deadline ? "run deadline reached" : repoReads >= ledger.limits.fileReadsPerRepo ? "per-repository file-read budget exhausted" : "file-read budget exhausted";
        const receipt = ledger.exhaustion ?? { questions: [], repositories: [], referencedFiles: [] };
        if (!receipt.referencedFiles.some((file) => file.repo === input.repo && file.path === input.path)) receipt.referencedFiles.push({ repo: input.repo, path: input.path, reason });
        ledger.exhaustion = receipt;
        return { provider: provider.name, repo: input.repo, path: input.path, readStatus: "unavailable", unavailableReason: reason };
      }
      ledger.consumed.fileReads += 1;
      ledger.consumed.rpcCount += 1;
      ledger.consumed.fileReadsByRepo[budgetRepo] = repoReads + 1;
      const file = await provider.getFile(input);
      if (file.path === input.path && file.content !== undefined && !file.unavailableReason && file.readStatus !== "unavailable") {
        acceptedReads.set(key, file);
      }
      return file;
    },
    ...(provider.getIssue ? { getIssue: async (input: { repo: string; number: number }) => {
      const budgetRepo = Object.keys(ledger.consumed.fileReadsByRepo).find((repo) => repo.toLowerCase() === input.repo.toLowerCase()) ?? input.repo;
      const repoReads = ledger.consumed.fileReadsByRepo[budgetRepo] ?? 0;
      const deadline = now().getTime() >= deadlineAt;
      const blocked = deadline || ledger.consumed.fileReads >= ledger.limits.fileReads || repoReads >= ledger.limits.fileReadsPerRepo;
      if (blocked) {
        if (deadline) ledger.cancelled = true;
        const reason = deadline ? "run deadline reached" : repoReads >= ledger.limits.fileReadsPerRepo ? "per-repository file-read budget exhausted" : "file-read budget exhausted";
        const receipt = ledger.exhaustion ?? { questions: [], repositories: [], referencedFiles: [] };
        const path = `issues/${input.number}`;
        if (!receipt.referencedFiles.some((file) => file.repo === input.repo && file.path === path)) receipt.referencedFiles.push({ repo: input.repo, path, reason });
        ledger.exhaustion = receipt;
        throw new Error(reason);
      }
      ledger.consumed.fileReads += 1;
      ledger.consumed.rpcCount += 1;
      ledger.consumed.fileReadsByRepo[budgetRepo] = repoReads + 1;
      return provider.getIssue!(input);
    } } : {}),
    ...(provider.getRepoTree ? { getRepoTree: (repo) => provider.getRepoTree!(repo) } : {}),
    ...(provider.cloneRepo ? { cloneRepo: (repo) => provider.cloneRepo!(repo) } : {}),
  };
}

function recordMetadataCall(ledger: BudgetLedger, kind: string): void {
  ledger.consumed.unbudgetedMetadataCalls = (ledger.consumed.unbudgetedMetadataCalls ?? 0) + 1;
  const breakdown = ledger.consumed.metadataCallBreakdown ?? (ledger.consumed.metadataCallBreakdown = {});
  breakdown[kind] = (breakdown[kind] ?? 0) + 1;
}
