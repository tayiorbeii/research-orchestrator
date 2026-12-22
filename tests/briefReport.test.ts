import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockEvidenceProvider } from "../src/adapters/MockEvidenceProvider.js";
import { executeBrief } from "../src/core/brief/executeBrief.js";
import { briefFeatureSpec, proofTargetsFromBrief } from "../src/core/brief/proofTargets.js";
import { deriveBriefCoverage } from "../src/core/assessment/briefCoverage.js";
import { assessBriefClaims } from "../src/core/assessment/claimLedger.js";
import { collectEvidence } from "../src/core/collectEvidence.js";
import { deriveBriefReport, isBriefRun, renderBriefResearchMd } from "../src/core/report/briefReport.js";
import { writeArtifacts } from "../src/core/writeArtifacts.js";
import type { CandidateRepo, ResearchRunV2 } from "../src/schemas/index.js";
import type { ResearchBrief } from "../src/schemas/researchBrief.js";
import { QuestionCoverageSchema, SourceObservationSchema, type SourceObservation } from "../src/schemas/researchContracts.js";
import { safeDecodeStrict, toStrictJsonSchema } from "../src/schemas/schemaHelpers.js";
import type { ProbeOutcome, SearchProbeV2 } from "../src/schemas/searchProbeV2.js";

const budgets = { maxQuestions: 6, queryUnits: 16, reconnaissanceReads: 4, fileReads: 48, fileReadsPerRepo: 12, refinementRounds: 0, refinementProbes: 0, deadlineMs: 60_000 };
const question = (id: string, statement: string, signals: string[], claimScope: "implemented" | "advertised" = "implemented"): ResearchBrief["questions"][number] => ({
  id, statement, intentHints: ["implementation_behavior"], required: true, answerScope: "one",
  obligations: [{ facts: [{ kind: "quotation", signals, claimScope }], combine: "all", scope: "same_repository" }],
});
const brief: ResearchBrief = {
  id: "report", revision: 1, goal: "Magic links with Convex Auth and Resend", mechanisms: [], vocabulary: [], seeds: [{ repo: "headcodecms/headcodecms", origin: "user_supplied" }, { repo: "justinwlin/convex-magic-link-authentication", origin: "user_supplied" }],
  allowedSourceKinds: ["repository_file"], budgets, readiness: { status: "ready" }, lookupOutcomes: [],
  questions: [
    question("q-provider", "How is the Resend provider configured?", ["Resend("]),
    question("q-middleware", "Is a route matcher used?", ["createRouteMatcher"]),
    question("q-docs-only", "Is SITE_URL documented in source?", ["SITE_URL"]),
  ],
};
const probe = (id: string, questionId: string): SearchProbeV2 => ({ id, questionIds: [questionId], mechanismIds: [], termIds: [], purpose: "discovery", intent: questionId, providerQuery: questionId, providerArgs: { endpoint: "codeSearch" }, expectedSourceKinds: ["repository_file"], expectedPaths: [], rationale: "t", alternativesLeftOpen: [], predecessorProbeIds: [] });
const compile = ((_b: unknown, _c: unknown, ledger: never) => ({ probes: brief.questions.map((item) => probe(`p-${item.id}`, item.id)), failures: [], ledger })) as never;

describe("brief report model", () => {
  it("lists supported findings, leads and gaps per question from the run", async () => {
    const run = await executeBrief(brief, { provider: new MockEvidenceProvider(), deterministic: true, validateBrief: (item) => ({ brief: item, issues: [] }), compileProbes: compile });
    expect(isBriefRun(run)).toBe(true);
    const report = deriveBriefReport(run as never, run.candidates.flatMap((candidate) => candidate.candidateSignals.flatMap((signal) => signal.evidence ?? [])), { status: run.outcome.status, reasons: run.outcome.reasons });
    const provider = report.questions.find((item) => item.id === "q-provider")!;
    expect(provider.status).toBe("satisfied");
    expect(provider.supported[0]).toMatchObject({ repo: "headcodecms/headcodecms", path: "convex/auth.ts", fact: "Resend(", revision: expect.stringMatching(/^[a-f0-9]{40}$/) });
    expect(provider.supported[0]?.line).toBeGreaterThan(0);
    expect(provider.unsatisfied).toEqual([]);
    const docs = report.questions.find((item) => item.id === "q-docs-only")!;
    expect(docs.status).not.toBe("satisfied");
    // README.md states SITE_URL, which an "implemented" fact cannot count: it is reported as a lead.
    expect(docs.leads).toContainEqual(expect.objectContaining({ repo: "justinwlin/convex-magic-link-authentication", path: "README.md" }));
    expect(docs.unsatisfied).toEqual(["SITE_URL"]);
    expect(report.candidates[0]).toMatchObject({ repo: "headcodecms/headcodecms", supported: 2 });
    expect(report.budget?.reads[0]).toBeGreaterThan(0);
    expect(report.synthetic).toBe(true);
    const optional = renderBriefResearchMd({
      ...report, status: "complete", reasons: ["provider_transport_failed"],
      questions: report.questions.map(q => ({ ...q, required: q.id !== "q-docs-only" })),
    });
    expect(optional).toContain("Questions satisfied: 2/3");
    expect(optional).toContain("Required questions satisfied: 2/2");
    expect(optional).toContain("At least one provider request failed");
  });

  it("renders the three artifacts from the report without a claim wall", async () => {
    const run = await executeBrief(brief, { provider: new MockEvidenceProvider(), deterministic: true, validateBrief: (item) => ({ brief: item, issues: [] }), compileProbes: compile });
    const root = await mkdtemp(join(tmpdir(), "brief-report-"));
    try {
      await writeArtifacts(run, root);
      const research = await readFile(join(root, "research.md"), "utf8");
      expect(research).toContain("## Findings by question");
      expect(research).toContain("Required questions satisfied: 2/3");
      expect(research).toContain("separate citations or an explicit gap");
      expect(research).toContain("### q-provider — How is the Resend provider configured?");
      expect(research).toContain("`convex/auth.ts`");
      expect(research).toContain("| Question | Compiled query | Endpoint | Outcome | Results |");
      expect(research).toContain("Leads (not proof)");
      expect(research).not.toContain("## Claim assessments");
      expect(research).toContain("Synthetic/mock evidence");
      expect(research.split("\n").filter((line) => line.startsWith("- `claim_")).length).toBe(0);
      const plan = await readFile(join(root, "plan.md"), "utf8");
      expect(plan).toContain("## What the evidence supports");
      expect(plan).toContain("## Gaps");
      expect(plan).toContain("Is SITE_URL documented in source?");
      const checklist = await readFile(join(root, "implementation-checklist.md"), "utf8");
      expect(checklist).toContain("- [ ] headcodecms/headcodecms `convex/auth.ts:");
      expect(checklist).toContain("## Resolve gaps");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("explains a needs_input run instead of rendering an empty report", async () => {
    const needsInput: ResearchBrief = { ...brief, readiness: { status: "needs_input", reasons: [{ code: "missing_vocabulary", questionIds: ["q-provider"], detail: "Name the provider symbol." }] }, lookupNeeds: [{ questionId: "q-provider", need: "vocabulary", suggestedSourceKinds: ["documentation_page"], remainingAllowance: 4 }] };
    const run = await executeBrief(needsInput, { provider: new MockEvidenceProvider(), deterministic: true, validateBrief: (item) => ({ brief: item, issues: [] }), compileProbes: compile });
    const report = deriveBriefReport(run as never, [], { status: run.outcome.status, reasons: run.outcome.reasons });
    const markdown = renderBriefResearchMd(report);
    expect(markdown).toContain("## Needs input");
    expect(markdown).toContain("missing_vocabulary (q-provider): Name the provider symbol.");
    expect(markdown).toContain("needs input before it can search");
  });
});

const time = "2026-01-01T00:00:00.000Z";
const repo = "fixture/clock";
const candidate = (identity: string, matchedPaths: string[] = []): CandidateRepo => {
  const [owner, name] = identity.split("/");
  return { repo: identity, owner: owner!, name: name!, defaultBranch: "a".repeat(40), matchedPaths, discoveredBy: [], candidateSignals: [] };
};
const quote = (path: string, signal: string, claimScope: "tested" | "implemented" = "implemented") => ({
  kind: "quotation" as const, path, signals: [signal], claimScope,
});
const observed = (id: string, path: string, identity = repo): SourceObservation => ({
  id, kind: "repository_file", repo: identity, path, readStatus: "complete", origin: "synthetic",
  revisionStatus: "unknown", retrievedAt: time, retrievalMethod: "getFile",
});

function fixtureRun(
  research: ResearchBrief, candidates: CandidateRepo[], observations: SourceObservation[],
  probesV2: SearchProbeV2[] = [], probeOutcomes: ProbeOutcome[] = [],
) {
  const candidateRepos = candidates.map((item) => item.repo);
  const assessments = assessBriefClaims(research, candidateRepos, observations);
  const coverage = deriveBriefCoverage({ brief: research, candidateRepos, observations, assessments, probes: probesV2, probeOutcomes });
  return {
    id: research.id, createdAt: time, goal: research.goal, schemaVersion: 2,
    evidencePolicyVersion: "phase2_claim_evidence_v2", providerName: "mock",
    brief: research, featureSpec: briefFeatureSpec(research), observations, assessments, candidates,
    candidateStates: [], explanations: [], explanationResults: [], warnings: [], artifacts: [], probes: [],
    selectedRepos: [], scoredCandidates: [], probesV2, probeOutcomes, ...coverage,
  } satisfies ResearchRunV2 & { brief: ResearchBrief };
}

const rustBrief: ResearchBrief = {
  ...brief, id: "clock", goal: "Clock implementation and tests", seeds: [{ repo, origin: "user_supplied" }],
  questions: [
    { ...question("q1", "Where does the clock advance?", ["tick()"]), obligations: [
      { facts: [quote("src/clock.rs", "fn tick()")], combine: "all", scope: "same_repository" },
    ] },
    { ...question("q2", "Where are the clock test assertions?", ["assert_eq!"]), obligations: [
      { facts: [quote("tests/clock.rs", "assert_eq!(tick(), 1)", "tested"), quote("src/clock.rs", "assert_eq!(tick(), 2)", "tested")], combine: "all", scope: "same_repository" },
    ] },
    { ...question("q3", "Where is the clock reset?", ["reset()"]), obligations: [
      { facts: [quote("src/clock.rs", "fn reset()")], combine: "all", scope: "same_repository" },
    ] },
  ],
};

describe("brief evidence receipts", () => {
  it("keeps the embedded Rust fact open and counts unique successful file reads", async () => {
    const paths = ["src/clock.rs", "tests/clock.rs"];
    const fixture = candidate(repo, paths);
    const provider = new MockEvidenceProvider({ fixture: { candidates: [fixture], fileContents: {
      [repo]: {
        "src/clock.rs": ["fn tick() -> u32 { 1 }", ...Array<string>(180).fill("// padded fixture line for a separate window"),
          "#[test] fn inline_clock() { assert_eq!(tick(), 2); }", "fn reset() {}"].join("\n"),
        "tests/clock.rs": "#[test] #[ignore] fn integration_clock() { assert_eq!(tick(), 1); }",
        "src/Clock.rs": "fn upper_case_path() {}",
      },
    } } });
    const targets = proofTargetsFromBrief(rustBrief);
    const first = await collectEvidence(provider, targets, fixture, () => new Date(time), { getReadOrigin: () => "direct_seed" });
    const windows = first.observations.filter(({ path }) => path === "src/clock.rs");
    expect(windows.length).toBeGreaterThan(1);
    expect(windows.every(({ readOrigin }) => readOrigin === "direct_seed")).toBe(true);
    const followUp = await collectEvidence(provider, targets, fixture, () => new Date(time), {
      paths: ["src/Clock.rs", "src/missing.rs"], observationOffset: first.observations.length, anchorOffset: first.anchors.length,
      getReadOrigin: (path) => path === "src/Clock.rs" ? "search_lead" : "direct_seed",
    });
    expect(followUp.observations).toMatchObject([
      { path: "src/Clock.rs", readOrigin: "search_lead" },
      { path: "src/missing.rs", readOrigin: "direct_seed", readStatus: "unavailable" },
    ]);
    const observations: SourceObservation[] = [...first.observations, ...followUp.observations,
      { ...windows[0]!, id: "duplicate", repo: "Fixture/Clock", readOrigin: "search_lead" },
      { ...observed("legacy", "src/legacy.rs"), readStatus: "partial" },
      { ...observed("proposal", "issues/1"), kind: "issue_proposal" },
      { ...observed("failed", "src/failed.rs"), readStatus: "failed", readOrigin: "direct_seed" },
    ];
    const run = fixtureRun(rustBrief, [fixture], observations);
    expect(run.coverage.map(({ status }) => status)).toEqual(["satisfied", "partial", "satisfied"]);
    expect(run.outcome.status).toBe("partial");
    expect(run.coverage[1]).toMatchObject({
      unsatisfiedObligations: ["assert_eq!(tick(), 2)"],
      candidateGaps: [{ repo, obligationIndex: 0, factIndex: 1 }],
      suggestedNextActions: expect.arrayContaining([expect.stringContaining("Manually inspect src/clock.rs")]),
    });
    const report = deriveBriefReport(run, first.anchors, run.outcome);
    expect(report.reads).toEqual({ files: 4, byOrigin: { direct_seed: 2, search_lead: 1, other: 1 }, proposals: 1, failedOrUnavailable: 2 });
    expect(report.candidates[0]?.filesRead).toBe(4);
    expect(report.questions[1]?.supported).toMatchObject([{ path: "tests/clock.rs" }]);
    const markdown = renderBriefResearchMd(report);
    expect(markdown).toContain("Unique repository files read: 4 (direct seed: 2, search lead: 1, other/unknown: 1)");
    expect(markdown).toContain("Missing facts by candidate");
    expect(markdown).toContain("fixture/clock · obligation 1, fact 2: assert_eq!(tick(), 2)");
    expect(markdown).toContain("Manually inspect src/clock.rs");

    const seedOnly = fixtureRun({ ...rustBrief, questions: [rustBrief.questions[0]!, rustBrief.questions[2]!] }, [fixture], first.observations);
    expect(seedOnly.outcome.status).toBe("complete");
    const seedReport = renderBriefResearchMd(deriveBriefReport(seedOnly, first.anchors, seedOnly.outcome));
    expect(seedReport).toContain("Unique repository files read: 2 (direct seed: 2, search lead: 0, other/unknown: 0)");
    expect(seedReport).toContain("| _none_ | - | - | not attempted | 0 | - |");

    const search = probe("p1", "q1");
    const throttled = fixtureRun(seedOnly.brief, [fixture], first.observations, [search], [{
      probeId: search.id, status: "failed", failureKind: "rate_limited", reason: "Search quota exhausted.",
      resultIds: [], queryUnits: 1, requestCount: 1, durationMs: 0, predecessorProbeIds: [],
    }]);
    expect(throttled.outcome).toEqual({ status: "complete", reasons: ["provider_rate_limited"] });
    expect(renderBriefResearchMd(deriveBriefReport(throttled, first.anchors, throttled.outcome)))
      .toContain("failed (rate_limited) | 0 |");
  });

  it("keeps split proof candidate-specific and picks the first equally covered repository", async () => {
    const splitFacts = [quote("src/alpha.rs", "fn alpha()"), quote("src/zeta.rs", "fn zeta()")];
    const obligation = { facts: splitFacts, combine: "all", scope: "same_repository" } as const;
    const waived = { ...obligation, combine: "any" } as const;
    const research: ResearchBrief = { ...rustBrief, questions: [
      { ...rustBrief.questions[0]!, obligations: [obligation, waived] },
      { ...rustBrief.questions[1]!, obligations: [{ ...obligation, scope: "across_examples" }] },
    ] };
    const candidates = [candidate("fixture/zeta", ["src/zeta.rs"]), candidate("fixture/alpha", ["src/alpha.rs"])];
    const provider = new MockEvidenceProvider({ fixture: { candidates, fileContents: {
      "fixture/alpha": { "src/alpha.rs": "fn alpha() {}" },
      "fixture/zeta": { "src/zeta.rs": "fn zeta() {}" },
    } } });
    const reads = await Promise.all(candidates.map((item) => collectEvidence(provider, proofTargetsFromBrief(research), item)));
    const run = fixtureRun(research, candidates, reads.flatMap(({ observations }) => observations));
    expect(run.coverage[0]).toMatchObject({
      status: "partial", unsatisfiedObligations: ["fn zeta()"],
      candidateGaps: [
        { repo: "fixture/alpha", obligationIndex: 0, factIndex: 1 },
        { repo: "fixture/zeta", obligationIndex: 0, factIndex: 0 },
      ],
    });
    expect(run.coverage[1]).toMatchObject({ status: "satisfied", unsatisfiedObligations: [] });
    expect(run.coverage[1]?.candidateGaps).toBeUndefined();
  });

  it("renders bounded receipt basis and retains an inconclusive zero-evidence outcome", () => {
    const search = probe("p1", "q1");
    const basis = `Provider returned zero results for this query. | <b>\n${"x".repeat(180)} tail`;
    const run = fixtureRun(rustBrief, [], [], [search], [{
      probeId: search.id, status: "succeeded", resultClass: "empty", basis,
      resultIds: [], queryUnits: 1, requestCount: 1, durationMs: 0, predecessorProbeIds: [],
    }]);
    expect(run.coverage[0]).toMatchObject({ status: "unresolved", unsatisfiedObligations: ["fn tick()"] });
    expect(run.coverage[0]?.candidateGaps).toBeUndefined();
    expect(run.outcome).toEqual({ status: "inconclusive", reasons: ["Required questions remain unsatisfied."] });
    const report = deriveBriefReport(run, [], run.outcome);
    const markdown = renderBriefResearchMd(report);
    expect(report.reads.files).toBe(0);
    expect(markdown).toContain("succeeded (empty) | 0 | Provider returned zero results for this query. &#124; &#60;b&#62;");
    expect(markdown).not.toContain(" tail");
    expect(markdown).toContain("established no supported finding");
  });
});

it("keeps the optional evidence fields in schema parity and decodes old records", async () => {
  const source = observed("old", "src/clock.rs");
  const coverage = fixtureRun(rustBrief, [], []).coverage[0]!;
  const cases = [
    { name: "source_observation", schema: SourceObservationSchema, field: "readOrigin" },
    { name: "question_coverage", schema: QuestionCoverageSchema, field: "candidateGaps" },
  ] as const;
  for (const { name, schema, field } of cases) {
    const json = JSON.parse(await readFile(new URL(`../schemas/${name}.schema.json`, import.meta.url), "utf8"));
    const generated = toStrictJsonSchema(schema);
    expect(json.required).not.toContain(field);
    expect(generated).toHaveProperty("required", json.required);
    expect(generated).toHaveProperty(`properties.${field}.anyOf.0`, json.properties[field]);
  }
  expect(safeDecodeStrict(SourceObservationSchema, source)).toMatchObject({ _tag: "Success", success: source });
  for (const readOrigin of ["direct_seed", "search_lead"]) {
    expect(safeDecodeStrict(SourceObservationSchema, { ...source, readOrigin })._tag).toBe("Success");
  }
  expect(safeDecodeStrict(SourceObservationSchema, { ...source, readOrigin: "unknown" })._tag).toBe("Failure");
  expect(safeDecodeStrict(QuestionCoverageSchema, coverage)).toMatchObject({ _tag: "Success", success: coverage });
  const gap = { repo, obligationIndex: 0, factIndex: 0 };
  expect(safeDecodeStrict(QuestionCoverageSchema, { ...coverage, candidateGaps: [gap] })._tag).toBe("Success");
  for (const invalid of [{ ...gap, repo: "" }, { ...gap, obligationIndex: -1 }, { ...gap, factIndex: 0.5 }]) {
    expect(safeDecodeStrict(QuestionCoverageSchema, { ...coverage, candidateGaps: [invalid] })._tag).toBe("Failure");
  }
});
