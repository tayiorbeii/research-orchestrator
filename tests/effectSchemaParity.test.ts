import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { draftBriefFromGoal } from "../src/core/brief/draftBriefFromGoal.js";
import { BriefSubmissionSchema } from "../src/core/brief/reviseBrief.js";
import { validateBrief } from "../src/core/brief/validateBrief.js";
import { createServer } from "../src/mcp/server.js";
import { writePlanArtifactInputSchema } from "../src/mcp/tools/writePlanArtifact.js";
import * as contracts from "../src/schemas/index.js";
import {
  decodeStrictSync, decodeSync, extractSchemaIssues, safeDecode, safeDecodeStrict, toStrictJsonSchema,
} from "../src/schemas/schemaHelpers.js";

const repo = "example/project";
const text = "implementation";
const fact = { kind: "quotation", signals: [text] };
const obligation = { facts: [fact], combine: "all", scope: "same_repository" };
const question = {
  id: "q1", statement: "Where is the implementation?", intentHints: ["implementation_behavior"],
  required: true, answerScope: text, obligations: [obligation],
};
const vocabulary = {
  id: "term-1", text, questionIds: ["q1"], kind: "symbol", origin: "user_supplied", status: "proposed",
};
const mechanism = { id: "mechanism-1", description: text, questionIds: ["q1"] };
const seed = { repo, origin: "user_supplied" };
const lookupOutcome = { questionId: "q1", sourceRef: "docs:example", status: "succeeded", termIdsGained: [] };
const lookupNeed = { questionId: "q1", need: "source", suggestedSourceKinds: ["repository_file"], remainingAllowance: 1 };
const readinessReason = { code: "missing_vocabulary", detail: text };
const needsInput = { status: "needs_input", reasons: [readinessReason] };
const brief = {
  id: "brief-1", revision: 1, goal: text, questions: [question], mechanisms: [mechanism],
  vocabulary: [vocabulary], seeds: [seed], allowedSourceKinds: ["repository_file"],
  budgets: { ...contracts.DEFAULT_BRIEF_BUDGETS }, readiness: needsInput,
  lookupOutcomes: [lookupOutcome], lookupNeeds: [lookupNeed],
  lineage: { parentId: "parent", parentRevision: 1, submissionId: "submission" },
  egressPolicy: { allowRestrictedLocalTerms: false },
};
const proof = { key: "feature", description: text, required: true, signals: [] };
const feature = {
  featureKey: "feature", goal: text, feature: text, goalKind: "application",
  stack: [], requiredConcepts: [], proofRequirements: [proof], libraries: [], providers: [],
  mustHave: [], shouldHave: [], exclude: [], likelyFiles: [],
};
const probe = { id: "p1", kind: "high_precision", query: text, rationale: text, expectedSignals: [] };
const probeV2 = {
  id: "p2", questionIds: ["q1"], mechanismIds: [], termIds: [], purpose: "discovery",
  intent: text, providerQuery: text, providerArgs: {}, expectedSourceKinds: [], expectedPaths: [],
  rationale: text, alternativesLeftOpen: [], predecessorProbeIds: [],
};
const probeOutcome = {
  probeId: "p2", status: "succeeded", resultClass: "relevant_leads", basis: text,
  resultIds: [], queryUnits: 1, requestCount: 1, predecessorProbeIds: [],
};
const budgetLedger = {
  limits: { ...contracts.DEFAULT_BUDGET_LEDGER_LIMITS },
  consumed: {
    queryUnits: 0, rpcCount: 0, reconnaissanceReads: 0, fileReads: 0, fileReadsByRepo: {},
    refinementRounds: 0, refinementProbes: 0,
  },
  cancelled: false,
};
const signal = { key: "feature", label: text, source: "mock", confidence: 0.5 };
const anchor = { id: "anchor", provider: "mock", path: "src/feature.ts", role: text, proofLevel: "partial" };
const candidate = { repo, owner: "example", name: "project", discoveredBy: [], matchedPaths: [], candidateSignals: [signal] };
const scored = {
  repo, score: 0.5, class: "production", positiveSignals: [signal], negativeSignals: [],
  missingProof: [], rejectionReasons: [], nextAction: "read_more",
};
const plan = {
  feature: text, files: [], implementationSteps: [], environmentVariables: [], tests: [], risks: [], evidence: [anchor],
};
const observation = {
  id: "observation", kind: "repository_file", revisionStatus: "immutable", retrievedAt: "2026-12-17",
  retrievalMethod: "getFile", readStatus: "complete", origin: "engine",
};
const factRef = { questionId: "q1", obligationIndex: 0, factIndex: 0, kind: "quotation" };
const assessment = {
  claimId: "claim", questionId: "q1", fact: factRef, subject: { repo }, assertion: text,
  requiredObservationIds: [], status: "partial", method: "exact_source_quotation",
  assessorOrigin: "engine", evidencePolicyVersion: "phase2_claim_evidence_v2",
  rationale: text, remainingObligations: [], limitations: [],
};
const coverage = {
  questionId: "q1", status: "satisfied", supportedClaimIds: [], partialClaimIds: [],
  contradictedClaimIds: [], unsatisfiedObligations: [], uninspectedCandidates: [],
  unavailableSources: [], suggestedNextActions: [],
};
const outcome = { status: "complete", reasons: [] };
const state = { repo, state: "eligible" };
const artifact = { path: "plan.md", kind: "plan", createdAt: "2026-12-17" };
const answer = { question: text, answer: text, evidence: [anchor], confidence: 0.5, verified: false };
const implementationMap = {
  dependencies: [], files: [], serverFlow: [], clientFlow: [], environmentVariables: [], pitfalls: [],
};
const explanation = { repo, source: "mock", answers: [answer], implementationMap, warnings: [] };
const explanationResult = { repo, status: "succeeded", explanation };
const run = {
  id: "run-1", createdAt: "2026-12-17", goal: text, featureSpec: feature, probes: [probe], candidates: [candidate],
  scoredCandidates: [scored], selectedRepos: [repo], explanations: [], artifacts: [artifact], warnings: [],
};
const versionedRun = {
  ...run, schemaVersion: 2, evidencePolicyVersion: "phase2_claim_evidence_v2", providerName: "mock",
  observations: [observation], assessments: [assessment], coverage: [coverage], outcome, candidateStates: [state],
  explanationResults: [explanationResult], brief, probesV2: [probeV2], probeOutcomes: [probeOutcome], budgetLedger,
};

type SchemaExports = {
  [K in keyof typeof contracts as typeof contracts[K] extends Schema.Constraint ? K : never]: typeof contracts[K];
};

const examples = {
  ArtifactRefSchema: artifact,
  AssessorOriginSchema: "engine",
  BriefFactSchema: fact,
  BriefMechanismSchema: mechanism,
  BriefObligationSchema: obligation,
  BriefQuestionSchema: question,
  BriefReadinessReasonSchema: readinessReason,
  BriefReadinessSchema: needsInput,
  BriefSeedSchema: seed,
  BudgetLedgerSchema: budgetLedger,
  BudgetLimitsSchema: brief.budgets,
  CandidateClassSchema: "production",
  CandidateRepoSchema: candidate,
  CandidateStateSchema: state,
  ClaimAssessmentMethodSchema: "exact_source_quotation",
  ClaimAssessmentSchema: assessment,
  ClaimEvidenceOriginSchema: "synthetic",
  ClaimFactRefSchema: factRef,
  ClaimStatusSchema: "supported",
  CompileFailureSchema: { questionId: "q1", qualifier: "lang", reason: text, degraded: true },
  EvidenceAnchorSchema: anchor,
  EvidenceOriginSchema: "repository_observation",
  EvidencePolicyVersionSchema: "phase2_claim_evidence_v2",
  EvidenceProviderNameSchema: "mock",
  EvidenceSupportMethodSchema: "exact_source_quotation",
  FeatureSpecSchema: feature,
  ImplementationMapSchema: implementationMap,
  LookupNeedSchema: lookupNeed,
  LookupOutcomeSchema: lookupOutcome,
  NextActionSchema: "read_more",
  ObservationOriginSchema: "engine",
  ObservationReadStatusSchema: "complete",
  PlanArtifactSchema: plan,
  ProbeOutcomeSchema: probeOutcome,
  ProofLevelSchema: "partial",
  ProofRequirementSchema: proof,
  QuestionCoverageSchema: coverage,
  QuestionCoverageStatusSchema: "satisfied",
  RejectionReasonSchema: "docs_only",
  RepoExplanationResultSchema: explanationResult,
  RepoPatternExplanationSchema: explanation,
  RepoQuestionAnswerSchema: answer,
  ResearchBriefSchema: brief,
  ResearchIntentHintSchema: "implementation_behavior",
  ResearchRunSchema: versionedRun,
  ResearchRunV2Schema: versionedRun,
  RevisionStatusSchema: "immutable",
  RunOutcomeSchema: outcome,
  RunOutcomeStatusSchema: "complete",
  ScoredCandidateSchema: scored,
  SearchProbeKindSchema: "high_precision",
  SearchProbePurposeSchema: "discovery",
  SearchProbeSchema: probe,
  SearchProbeV2Schema: probeV2,
  SignalSchema: signal,
  SignalSourceSchema: "mock",
  SourceObservationKindSchema: "repository_file",
  SourceObservationSchema: observation,
  VocabularyTermSchema: vocabulary,
} satisfies Record<keyof SchemaExports, unknown>;

type ExportedTypes = {
  ArtifactRef: contracts.ArtifactRef;
  BriefFact: contracts.BriefFact;
  BudgetLedger: contracts.BudgetLedger;
  BudgetLimits: contracts.BudgetLimits;
  CandidateClass: contracts.CandidateClass;
  CandidateRepo: contracts.CandidateRepo;
  CandidateState: contracts.CandidateState;
  ClaimAssessment: contracts.ClaimAssessment;
  ClaimFactRef: contracts.ClaimFactRef;
  CompileFailure: contracts.CompileFailure;
  EvidenceAnchor: contracts.EvidenceAnchor;
  EvidenceProviderName: contracts.EvidenceProviderName;
  FeatureSpec: contracts.FeatureSpec;
  ImplementationMap: contracts.ImplementationMap;
  NextAction: contracts.NextAction;
  PlanArtifact: contracts.PlanArtifact;
  ProbeOutcome: contracts.ProbeOutcome;
  ProofLevel: contracts.ProofLevel;
  ProofRequirement: contracts.ProofRequirement;
  QuestionCoverage: contracts.QuestionCoverage;
  RejectionReason: contracts.RejectionReason;
  RepoExplanationResult: contracts.RepoExplanationResult;
  RepoPatternExplanation: contracts.RepoPatternExplanation;
  RepoQuestionAnswer: contracts.RepoQuestionAnswer;
  ResearchBrief: contracts.ResearchBrief;
  ResearchRun: contracts.ResearchRun;
  ResearchRunV2: contracts.ResearchRunV2;
  RunOutcome: contracts.RunOutcome;
  ScoredCandidate: contracts.ScoredCandidate;
  SearchProbe: contracts.SearchProbe;
  SearchProbeKind: contracts.SearchProbeKind;
  SearchProbeV2: contracts.SearchProbeV2;
  Signal: contracts.Signal;
  SignalSource: contracts.SignalSource;
  SourceObservation: contracts.SourceObservation;
  SourceObservationKind: contracts.SourceObservationKind;
  VocabularyTerm: contracts.VocabularyTerm;
};

describe("Effect research contract parity", () => {
  const schemaNames = Object.keys(examples) as (keyof SchemaExports)[];

  it.each(schemaNames)("%s decodes its sample and rejects null", (name) => {
    const schema = contracts[name];
    expect(decodeStrictSync(schema, examples[name])).toEqual(examples[name]);
    expect(safeDecodeStrict(schema, null)._tag).toBe("Failure");
  });

  it("preserves all 37 public type names and mutable decoded shapes", () => {
    expectTypeOf<ExportedTypes>().toEqualTypeOf<{
      [Name in keyof ExportedTypes]: Schema.Schema.Type<SchemaExports[`${Name}Schema`]>;
    }>();
    expectTypeOf<contracts.DetectedRunVersion>().toEqualTypeOf<"v1" | "v2" | "unknown">();
    const value = decodeStrictSync(contracts.ResearchRunV2Schema, versionedRun);
    value.brief!.questions[0]!.statement = "Updated question";
    value.brief!.vocabulary.push(decodeStrictSync(contracts.VocabularyTermSchema, vocabulary));
    value.budgetLedger!.consumed.fileReadsByRepo[repo] = 1;
    value.featureSpec.proofRequirements[0]!.signals.push("symbol");
    expect(value.brief?.questions[0]?.statement).toBe("Updated question");
    expect(value.brief?.vocabulary).toHaveLength(2);
    expect(value.budgetLedger?.consumed.fileReadsByRepo[repo]).toBe(1);
    expect(value.featureSpec.proofRequirements[0]?.signals).toEqual(["symbol"]);
  });

  const strictStructs = [
    ["fact dependency", contracts.BriefFactSchema.cases.dependency, { kind: "dependency", packageName: "example" }],
    ["fact config", contracts.BriefFactSchema.cases.config, { kind: "config", keyPath: "feature.enabled" }],
    ["fact workflow", contracts.BriefFactSchema.cases.workflow, { kind: "workflow", command: "npm test" }],
    ["fact quotation", contracts.BriefFactSchema.cases.quotation, fact],
    ["obligation", contracts.BriefObligationSchema, obligation],
    ["question", contracts.BriefQuestionSchema, question],
    ["vocabulary", contracts.VocabularyTermSchema, vocabulary],
    ["mechanism", contracts.BriefMechanismSchema, mechanism],
    ["seed", contracts.BriefSeedSchema, seed],
    ["lookup outcome", contracts.LookupOutcomeSchema, lookupOutcome],
    ["lookup need", contracts.LookupNeedSchema, lookupNeed],
    ["readiness reason", contracts.BriefReadinessReasonSchema, readinessReason],
    ["ready", contracts.BriefReadinessSchema.cases.ready, { status: "ready" }],
    ["needs input", contracts.BriefReadinessSchema.cases.needs_input, needsInput],
    ["budgets", contracts.BudgetLimitsSchema, brief.budgets],
    ["lineage", contracts.ResearchBriefSchema.fields.lineage, brief.lineage],
    ["egress policy", contracts.ResearchBriefSchema.fields.egressPolicy, brief.egressPolicy],
    ["brief", contracts.ResearchBriefSchema, brief],
  ] as const;

  it.each(strictStructs)("%s rejects excess keys in standard, strict, and JSON Schema modes", (_name, schema, value) => {
    expect(Schema.decodeUnknownResult(schema)(value)._tag).toBe("Success");
    expect(Schema.decodeUnknownResult(schema)({ ...value, unexpected: true })._tag).toBe("Failure");
    expect(safeDecodeStrict(schema, value)._tag).toBe("Success");
    expect(safeDecodeStrict(schema, { ...value, unexpected: true })._tag).toBe("Failure");
    const json = toStrictJsonSchema(schema);
    if (json.type === "object") {
      expect(json).toHaveProperty("additionalProperties", false);
    } else {
      expect(json).toMatchObject({ anyOf: expect.arrayContaining([
        expect.objectContaining({ type: "object", additionalProperties: false }),
      ]) });
    }
  });

  it("rejects nested and tagged-union excess keys with standard Effect decoding", () => {
    const decodeBrief = Schema.decodeUnknownResult(contracts.ResearchBriefSchema);
    expect(decodeBrief({ ...brief, unexpected: true })._tag).toBe("Failure");
    expect(decodeBrief({ ...brief, lineage: { ...brief.lineage, extra: 1 } })._tag).toBe("Failure");
    expect(decodeBrief({ ...brief, egressPolicy: { allowRestrictedLocalTerms: false, extra: 1 } })._tag).toBe("Failure");
    expect(decodeBrief({ ...brief, readiness: { status: "ready", extra: 1 } })._tag).toBe("Failure");
    expect(Schema.decodeUnknownResult(contracts.BriefReadinessSchema.cases.ready)({ status: "ready", extra: 1 })._tag).toBe("Failure");
    expect(Schema.decodeUnknownResult(BriefSubmissionSchema)({ terms: [], lookupOutcomes: [], extra: 1 })._tag).toBe("Failure");
  });

  const defaults = [
    [contracts.FeatureSpecSchema, feature, "goalKind", "application"],
    [contracts.FeatureSpecSchema, feature, "libraries", []],
    [contracts.FeatureSpecSchema, feature, "providers", []],
    [contracts.FeatureSpecSchema, feature, "mustHave", []],
    [contracts.FeatureSpecSchema, feature, "shouldHave", []],
    [contracts.FeatureSpecSchema, feature, "exclude", []],
    [contracts.FeatureSpecSchema, feature, "likelyFiles", []],
    [contracts.ProofRequirementSchema, proof, "signals", []],
    [contracts.SearchProbeSchema, probe, "expectedSignals", []],
    [contracts.PlanArtifactSchema, plan, "environmentVariables", []],
    [contracts.PlanArtifactSchema, plan, "tests", []],
    [contracts.PlanArtifactSchema, plan, "risks", []],
    [contracts.ResearchRunSchema, run, "explanations", []],
  ] as const;

  it.each(defaults.map(([schema, value, key, fallback]) => ({ schema, value, key, fallback })))(
    "defaults $key for missing or undefined fields and advertises the same default",
    ({ schema, value, key, fallback }) => {
      const missing: Record<string, unknown> = { ...value };
      delete missing[key];
      const decoded = decodeStrictSync(schema, missing);
      expect(decoded).toHaveProperty(key, fallback);
      expect(decodeStrictSync(schema, { ...missing, [key]: undefined })).toHaveProperty(key, fallback);
      if (Array.isArray(fallback)) {
        expect(Reflect.get(decoded, key)).not.toBe(Reflect.get(decodeStrictSync(schema, missing), key));
      }
      expect(toStrictJsonSchema(schema)).toHaveProperty(["properties", key, "default"], fallback);
    },
  );

  it("keeps custom issue codes, paths, and messages", () => {
    const custom = (key: string, message: string) => ({ code: "custom", path: [key], message });
    const requiredWhenBrief = ["probeOutcomes", "budgetLedger"].map((key) => custom(key, "Required when brief is present"));
    const requiredForV2 = ["observations", "assessments", "coverage", "outcome", "candidateStates", "explanationResults"]
      .map((key) => custom(key, "Required for schemaVersion 2"));
    const cases = [
      [contracts.BriefFactSchema, { ...fact, path: "tests/*.ts", claimScope: "tested" }, [
        custom("path", "Tested quotations require an exact test-source path."),
      ]],
      [contracts.ProbeOutcomeSchema, { ...probeOutcome, basis: undefined }, [
        custom("basis", "Successful outcomes require a result class and its basis."),
      ]],
      [contracts.ProbeOutcomeSchema, { ...probeOutcome, status: "failed" }, [
        custom("resultClass", "Only successful outcomes have a result class."),
      ]],
      [contracts.ResearchRunV2Schema, { ...versionedRun, probeOutcomes: undefined, budgetLedger: undefined }, requiredWhenBrief],
      [contracts.ResearchRunSchema, { ...run, schemaVersion: 2, brief }, [
        ...requiredForV2, custom("evidencePolicyVersion", "Version 2 runs require the v2 evidence policy"), ...requiredWhenBrief,
      ]],
    ] as const;
    for (const [schema, value, issues] of cases) {
      const parsed = safeDecodeStrict(schema, value);
      expect(parsed._tag).toBe("Failure");
      if (parsed._tag === "Failure") expect(extractSchemaIssues(parsed.failure)).toEqual(issues);
    }
    const invalid = { ...brief, questions: [{ ...question, obligations: [{ ...obligation, facts: [{ ...fact, claimScope: "tested", path: " " }] }] }] };
    expect(validateBrief(invalid).issues).toContainEqual({
      code: "invalid_custom", path: ["questions", 0, "obligations", 0, "facts", 0, "path"],
      message: "Tested quotations require an exact test-source path.",
    });
  });

  it("collects cross-field issues alongside refinement failures only when dependent field types are usable", () => {
    const emptySignals = safeDecodeStrict(contracts.BriefFactSchema, {
      kind: "quotation", path: "tests/*.ts", signals: [], claimScope: "tested",
    });
    expect(emptySignals._tag).toBe("Failure");
    if (emptySignals._tag === "Failure") {
      const issues = extractSchemaIssues(emptySignals.failure);
      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "too_small", path: ["signals"] }),
        expect.objectContaining({ code: "custom", path: ["path"], message: "Tested quotations require an exact test-source path." }),
      ]));
    }

    const nonArraySignals = safeDecodeStrict(contracts.BriefFactSchema, {
      kind: "quotation", path: "tests/*.ts", signals: "not-array", claimScope: "tested",
    });
    expect(nonArraySignals._tag).toBe("Failure");
    if (nonArraySignals._tag === "Failure") {
      expect(extractSchemaIssues(nonArraySignals.failure)).toEqual([
        expect.objectContaining({ code: "invalid_type", path: ["signals"] }),
      ]);
    }

    const probeMulti = safeDecodeStrict(contracts.ProbeOutcomeSchema, {
      ...probeOutcome, status: "failed", resultClass: "empty", queryUnits: -1,
    });
    expect(probeMulti._tag).toBe("Failure");
    if (probeMulti._tag === "Failure") {
      expect(extractSchemaIssues(probeMulti.failure)).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "too_small", path: ["queryUnits"] }),
        expect.objectContaining({ code: "custom", path: ["resultClass"] }),
      ]));
    }

    const runV2Multi = safeDecodeStrict(contracts.ResearchRunV2Schema, {
      ...versionedRun, id: "", probeOutcomes: undefined, budgetLedger: undefined,
    });
    expect(runV2Multi._tag).toBe("Failure");
    if (runV2Multi._tag === "Failure") {
      expect(extractSchemaIssues(runV2Multi.failure)).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "too_small", path: ["id"] }),
        expect.objectContaining({ code: "custom", path: ["probeOutcomes"] }),
        expect.objectContaining({ code: "custom", path: ["budgetLedger"] }),
      ]));
    }

    const runV1Multi = safeDecodeStrict(contracts.ResearchRunSchema, {
      ...run, id: "", schemaVersion: 2, brief,
    });
    expect(runV1Multi._tag).toBe("Failure");
    if (runV1Multi._tag === "Failure") {
      expect(extractSchemaIssues(runV1Multi.failure)).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "too_small", path: ["id"] }),
        expect.objectContaining({ code: "custom", path: ["observations"] }),
        expect.objectContaining({ code: "custom", path: ["evidencePolicyVersion"] }),
        expect.objectContaining({ code: "custom", path: ["budgetLedger"] }),
      ]));
    }
  });

  it("dispatches by the original discriminants and transforms a draft's goal", () => {
    expect(contracts.BriefFactSchema.discriminants).toEqual(["dependency", "config", "workflow", "quotation"]);
    expect(contracts.BriefReadinessSchema.discriminants).toEqual(["ready", "needs_input"]);
    expect(contracts.RepoExplanationResultSchema.discriminants).toEqual(["succeeded", "failed"]);
    expect(safeDecodeStrict(contracts.BriefReadinessSchema, { ...needsInput, status: "ready" })._tag).toBe("Failure");
    expect(safeDecodeStrict(contracts.RepoExplanationResultSchema, { ...explanationResult, status: "failed" })._tag).toBe("Failure");
    expect(draftBriefFromGoal("  Find a source example for Astro middleware. \n").goal)
      .toBe("Find a source example for Astro middleware.");
  });

  it("strips unknown keys from legacy run envelopes but enforces nested briefs", () => {
    expect(decodeSync(contracts.ResearchRunSchema, { ...run, historicalField: 42 })).toEqual(run);
    const result = safeDecode(contracts.ResearchRunV2Schema, { ...versionedRun, brief: { ...brief, unexpected: true } });
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(extractSchemaIssues(result.failure)[0]?.path[0]).toBe("brief");
  });

  it("accepts undefined in JavaScript without advertising null in JSON", () => {
    expect(decodeStrictSync(contracts.CandidateRepoSchema, { ...candidate, defaultBranch: undefined }))
      .toHaveProperty("defaultBranch", undefined);
    expect(safeDecodeStrict(contracts.CandidateRepoSchema, { ...candidate, defaultBranch: null })._tag)
      .toBe("Failure");
    expect(toStrictJsonSchema(contracts.CandidateRepoSchema))
      .toHaveProperty(["properties", "defaultBranch", "anyOf"], [{ type: "string" }, { not: {} }]);
  });

  it("preserves JavaScript infinity acceptance for unbounded numbers", () => {
    expect(decodeStrictSync(contracts.CandidateRepoSchema, { ...candidate, stars: Infinity }).stars).toBe(Infinity);
    expect(safeDecodeStrict(contracts.CandidateRepoSchema, { ...candidate, stars: NaN })._tag).toBe("Failure");
    expect(toStrictJsonSchema(contracts.CandidateRepoSchema))
      .toHaveProperty(["properties", "stars", "anyOf"], [{ type: "number" }, { not: {} }, { not: {} }]);
  });

  it("accepts historical whole numbers outside the safe-integer range", () => {
    const queryUnits = Number.MAX_SAFE_INTEGER + 1;
    expect(decodeStrictSync(contracts.ProbeOutcomeSchema, { ...probeOutcome, queryUnits }).queryUnits).toBe(queryUnits);
    expect(toStrictJsonSchema(contracts.ProbeOutcomeSchema))
      .toHaveProperty(["properties", "queryUnits"], { type: "integer", minimum: 0 });
  });

  it("preserves definitions and their strictness when exporting references", () => {
    const named = Schema.Struct({ name: Schema.String }).annotate({ identifier: "Named" });
    const json = toStrictJsonSchema(Schema.Struct({ entry: named }));
    expect(json).toHaveProperty(["properties", "entry", "$ref"], "#/$defs/Named");
    expect(json).toHaveProperty(["$defs", "Named", "additionalProperties"], false);
  });
});

describe("MCP Effect inputs", () => {
  it("accepts a complete v2 run with lineage as inline artifact input", () => {
    const researchRun = { ...versionedRun, parentRunId: run.id };
    expect(decodeStrictSync(writePlanArtifactInputSchema, { outDir: "unused", researchRun }))
      .toHaveProperty(["researchRun", "parentRunId"], run.id);
  });

  it("advertises and enforces strict tool schemas over MCP", async () => {
    const server = createServer();
    const client = new Client({ name: "parity-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    try {
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      const legacyInputs = {
        "research.planResearch": { goal: "Find a source example for Astro middleware." },
        "research.findImplementations": { goal: text },
        "research.scoreRepos": { featureSpec: feature, candidates: [] },
        "research.explainRepoPattern": { featureSpec: feature, repos: [repo] },
        "research.writePlanArtifact": { outDir: "unused" },
      };
      expect(tools.map(({ name }) => name)).toEqual(expect.arrayContaining([
        ...Object.keys(legacyInputs),
        "research.plan", "research.find", "research.artifacts",
        "gh.searchCode", "gh.searchRepos", "gh.getFile", "gh.getTree", "gh.getPr", "gh.searchIssues", "gh.getIssue",
        "repo.explain", "repo.map", "repo.callGraph", "cache.clear", "system.doctor", "system.eval", "system.schema",
      ]));
      expect(tools).toHaveLength(22);
      for (const tool of tools) {
        expect(tool.inputSchema.additionalProperties).toBe(false);
      }
      for (const [name, args] of Object.entries(legacyInputs)) {
        await expect(
          client.callTool({ name, arguments: { ...args, unexpected: true } }),
        ).rejects.toMatchObject({ code: ErrorCode.InvalidParams, message: expect.stringContaining("unexpected") });
      }
      for (const [name, args] of [
        ["gh.getFile", { repo, path: "README.md" }],
        ["gh.searchIssues", { query: "magic links", repo }],
        ["gh.getIssue", { repo, number: 12 }],
        ["repo.map", { path: "." }],
      ] as const) {
        await expect(
          client.callTool({ name, arguments: { ...args, unexpected: true } }),
        ).rejects.toMatchObject({ code: ErrorCode.InvalidParams, message: expect.stringContaining("unexpected") });
      }
      await expect(
        client.callTool({ name: "repo.map", arguments: { repo, ref: "main" } }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

      await expect(
        client.callTool({ name: "research.planResearch", arguments: { goal: 123 } as never }),
      ).rejects.toSatisfy((error: unknown) =>
        error instanceof McpError &&
        error.code === ErrorCode.InvalidParams &&
        error.message.includes("Expected string") &&
        !error.message.includes("Expected undefined")
      );

      await expect(
        client.callTool({ name: "research.planResearch" }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

      await expect(
        client.callTool({ name: "research.planResearch", arguments: {} }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

      await expect(
        client.callTool({ name: "research.findImplementations", arguments: {} }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

      const ownedPlan = await client.callTool({ name: "research.plan", arguments: legacyInputs["research.planResearch"] });
      expect(ownedPlan).toMatchObject({ content: [{ text: expect.stringContaining('"researchPerformed": false') }] });

      const planInput = tools.find(({ name }) => name === "research.planResearch")?.inputSchema;
      expect(planInput?.properties?.brief).toMatchObject({ anyOf: expect.arrayContaining([
        expect.objectContaining({ additionalProperties: false }),
      ]) });
      const submissionSchema = JSON.stringify(planInput?.properties?.submission);
      expect(submissionSchema).toContain("termIdsGained");
      expect(submissionSchema).toContain("additionalProperties");

      await expect(
        client.callTool({
          name: "research.planResearch", arguments: { brief: { ...brief, unexpected: true } },
        }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams, message: expect.stringContaining("unexpected") });

      const structuredSubmissionIssues = await client.callTool({
        name: "research.planResearch",
        arguments: {
          brief,
          submission: {
            terms: [{ ...vocabulary, extra: true }],
            lookupOutcomes: [],
          },
        },
      });
      expect(structuredSubmissionIssues.isError).toBeUndefined();
      expect(structuredSubmissionIssues).toMatchObject({
        content: [{ text: expect.stringContaining("invalid_unrecognized_keys") }],
      });

      const valid = await client.callTool({ name: "research.planResearch", arguments: legacyInputs["research.planResearch"] });
      expect(valid).toMatchObject({ content: [{ text: expect.stringContaining('"researchPerformed": false') }] });
      expect(valid.isError).toBeUndefined();

      const researchError = await client.callTool({ name: "research.writePlanArtifact", arguments: { outDir: "unused" } });
      expect(researchError).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('"code": "artifact_write_failed"') }] });
      const cacheError = await client.callTool({
        name: "research.writePlanArtifact", arguments: { runId: randomUUID(), outDir: "unused" },
      });
      expect(cacheError).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('"code": "not_found"') }] });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("enforces tool call deadlines on createServer", async () => {
    const server = createServer({ timeoutMsFor: () => 1 });
    const client = new Client({ name: "timeout-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    try {
      await client.connect(clientTransport);
      await expect(
        client.callTool({ name: "system.eval", arguments: {} }),
      ).rejects.toMatchObject({ code: ErrorCode.InternalError, message: expect.stringContaining("Tool call timed out.") });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
