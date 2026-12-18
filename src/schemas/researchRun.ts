import { Schema } from "effect";
import { mutableArray, mutableStruct, optional, strictNested, withCrossFieldIssues, withDefault } from "./schemaHelpers.js";
import { FeatureSpecSchema } from "./featureSpec.js";
import { SearchProbeSchema } from "./searchProbe.js";
import { CandidateRepoSchema } from "./candidateRepo.js";
import { ScoredCandidateSchema } from "./scoredCandidate.js";
import { EvidenceAnchorSchema, EvidencePolicyVersionSchema, EvidenceProviderNameSchema } from "./evidenceAnchor.js";
import {
  CandidateStateSchema,
  ClaimAssessmentSchema,
  QuestionCoverageSchema,
  RunOutcomeSchema,
  SourceObservationSchema,
} from "./researchContracts.js";
import { BudgetLedgerSchema, ProbeOutcomeSchema, SearchProbeV2Schema } from "./searchProbeV2.js";
import { ResearchBriefSchema } from "./researchBrief.js";

export const ArtifactRefSchema = mutableStruct({
  path: Schema.NonEmptyString,
  kind: Schema.Literals(["research", "plan", "evidence", "checklist", "report"]),
  createdAt: Schema.String,
});
export type ArtifactRef = Schema.Schema.Type<typeof ArtifactRefSchema>;

export const EvidenceOriginSchema = Schema.Literals([
  "repository_observation",
  "synthetic_mock",
  "legacy_unvalidated",
]);

export const RepoQuestionAnswerSchema = mutableStruct({
  question: Schema.String,
  answer: Schema.String,
  source: optional(Schema.Literals(["deepwiki", "github_fallback", "hybrid", "mock"])),
  evidence: mutableArray(EvidenceAnchorSchema),
  evidenceStatus: optional(Schema.Literals(["attached", "none"])),
  evidenceNote: optional(Schema.String),
  confidence: optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  verified: Schema.Boolean,
  retrievedAt: optional(Schema.String),
});
export type RepoQuestionAnswer = Schema.Schema.Type<typeof RepoQuestionAnswerSchema>;

export const ImplementationMapSchema = mutableStruct({
  dependencies: mutableArray(Schema.String),
  files: mutableArray(
    mutableStruct({
      path: Schema.String,
      role: Schema.String,
      keyExports: optional(mutableArray(Schema.String)),
      evidence: mutableArray(EvidenceAnchorSchema),
    }),
  ),
  serverFlow: mutableArray(Schema.String),
  clientFlow: mutableArray(Schema.String),
  environmentVariables: mutableArray(Schema.String),
  routeProtection: optional(mutableArray(Schema.String)),
  tests: optional(mutableArray(Schema.String)),
  pitfalls: mutableArray(Schema.String),
});
export type ImplementationMap = Schema.Schema.Type<typeof ImplementationMapSchema>;

export const RepoPatternExplanationSchema = mutableStruct({
  repo: Schema.String,
  evidencePolicyVersion: optional(EvidencePolicyVersionSchema),
  evidenceOrigin: optional(EvidenceOriginSchema),
  source: Schema.Literals(["deepwiki", "github_fallback", "hybrid", "mock"]),
  freshness: optional(mutableStruct({
    checkedAt: Schema.String,
    lastIndexedAt: optional(Schema.String),
    indexedCommit: optional(Schema.String),
    stale: optional(Schema.Boolean),
  })),
  answers: mutableArray(RepoQuestionAnswerSchema),
  implementationMap: ImplementationMapSchema,
  warnings: mutableArray(Schema.String),
});
export type RepoPatternExplanation = Schema.Schema.Type<typeof RepoPatternExplanationSchema>;

export const RepoExplanationResultSchema = Schema.Union([
  mutableStruct({ repo: Schema.NonEmptyString, status: Schema.Literal("succeeded"), explanation: RepoPatternExplanationSchema }),
  mutableStruct({ repo: Schema.NonEmptyString, status: Schema.Literal("failed"), error: Schema.NonEmptyString, errorClass: optional(Schema.String) }),
]).pipe(Schema.toTaggedUnion("status"));
export type RepoExplanationResult = Schema.Schema.Type<typeof RepoExplanationResultSchema>;

/** Mirrors schemas/research_run.schema.json. */
const ResearchRunBaseSchema = mutableStruct({
  id: Schema.NonEmptyString,
  evidencePolicyVersion: optional(EvidencePolicyVersionSchema),
  evidenceOrigin: optional(EvidenceOriginSchema),
  providerName: optional(EvidenceProviderNameSchema),
  createdAt: Schema.String,
  goal: Schema.String,
  featureSpec: FeatureSpecSchema,
  probes: mutableArray(SearchProbeSchema),
  candidates: mutableArray(CandidateRepoSchema),
  scoredCandidates: mutableArray(ScoredCandidateSchema),
  selectedRepos: mutableArray(Schema.String),
  explanations: withDefault(mutableArray(RepoPatternExplanationSchema), []),
  artifacts: mutableArray(ArtifactRefSchema),
  warnings: mutableArray(Schema.String),
});

const RunBriefSchema = strictNested(ResearchBriefSchema);

export const ResearchRunV2Schema = withCrossFieldIssues(
  ResearchRunBaseSchema.pipe(Schema.fieldsAssign(mutableStruct({
    schemaVersion: Schema.Literal(2),
    evidencePolicyVersion: Schema.Literal("phase2_claim_evidence_v2"),
    parentRunId: optional(Schema.NonEmptyString),
    providerName: EvidenceProviderNameSchema,
    observations: mutableArray(SourceObservationSchema),
    assessments: mutableArray(ClaimAssessmentSchema),
    coverage: mutableArray(QuestionCoverageSchema),
    outcome: RunOutcomeSchema,
    candidateStates: mutableArray(CandidateStateSchema),
    explanationResults: mutableArray(RepoExplanationResultSchema),
    brief: optional(RunBriefSchema),
    probesV2: optional(mutableArray(SearchProbeV2Schema)),
    compiledProbes: optional(mutableArray(SearchProbeV2Schema)),
    probeOutcomes: optional(mutableArray(ProbeOutcomeSchema)),
    budgetLedger: optional(BudgetLedgerSchema),
  }).fields)),
  briefRunIssues,
);
export type ResearchRunV2 = Schema.Schema.Type<typeof ResearchRunV2Schema>;

export const ResearchRunSchema = withCrossFieldIssues(
  ResearchRunBaseSchema.pipe(Schema.fieldsAssign(mutableStruct({
    schemaVersion: optional(Schema.Literal(2)),
    observations: optional(mutableArray(SourceObservationSchema)),
    assessments: optional(mutableArray(ClaimAssessmentSchema)),
    coverage: optional(mutableArray(QuestionCoverageSchema)),
    outcome: optional(RunOutcomeSchema),
    candidateStates: optional(mutableArray(CandidateStateSchema)),
    explanationResults: optional(mutableArray(RepoExplanationResultSchema)),
    brief: optional(RunBriefSchema),
    probesV2: optional(mutableArray(SearchProbeV2Schema)),
    compiledProbes: optional(mutableArray(SearchProbeV2Schema)),
    probeOutcomes: optional(mutableArray(ProbeOutcomeSchema)),
    budgetLedger: optional(BudgetLedgerSchema),
  }).fields)),
  (run) => {
    if (run.schemaVersion !== 2) return [];
    const issues: Schema.FilterIssue[] = [];
    for (const key of ["observations", "assessments", "coverage", "outcome", "candidateStates", "explanationResults"] as const) {
      if (run[key] === undefined) issues.push({ path: [key], issue: "Required for schemaVersion 2" });
    }
    if (run.evidencePolicyVersion !== "phase2_claim_evidence_v2") {
      issues.push({ path: ["evidencePolicyVersion"], issue: "Version 2 runs require the v2 evidence policy" });
    }
    return [...issues, ...briefRunIssues(run)];
  },
);
export type ResearchRun = Schema.Schema.Type<typeof ResearchRunSchema>;

function briefRunIssues(run: { brief?: unknown; probeOutcomes?: unknown; budgetLedger?: unknown }): Schema.FilterIssue[] {
  const issues: Schema.FilterIssue[] = [];
  if (run.brief !== undefined) {
    for (const key of ["probeOutcomes", "budgetLedger"] as const) {
      if (run[key] === undefined) issues.push({ path: [key], issue: "Required when brief is present" });
    }
  }
  return issues;
}

export type DetectedRunVersion = "v1" | "v2" | "unknown";

/** Detects envelope generation without loading, mutating, or trusting run data. */
export function detectRunVersion(raw: unknown): DetectedRunVersion {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "unknown";
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion === 2) return "v2";
  if (record.schemaVersion !== undefined) return "unknown";
  const legacyEnvelopeKeys = ["id", "createdAt", "goal", "featureSpec", "probes", "candidates", "scoredCandidates", "selectedRepos"];
  return legacyEnvelopeKeys.every((key) => key in record) ? "v1" : "unknown";
}
