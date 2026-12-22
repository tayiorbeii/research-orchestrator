import { Schema } from "effect";
import { Integer, mutableArray, mutableStruct, optional } from "./schemaHelpers.js";
import { EvidenceAnchorSchema, EvidencePolicyVersionSchema, EvidenceProviderNameSchema } from "./evidenceAnchor.js";

export const SourceObservationKindSchema = Schema.Literals([
  "repository_file", "repository_metadata", "documentation_page", "issue_proposal", "local_artifact", "synthetic_fixture",
]);
export type SourceObservationKind = Schema.Schema.Type<typeof SourceObservationKindSchema>;
export const RevisionStatusSchema = Schema.Literals(["immutable", "moving_ref", "unknown"]);
export const ObservationReadStatusSchema = Schema.Literals(["complete", "partial", "unavailable", "failed"]);
export const ObservationOriginSchema = Schema.Literals(["engine", "external", "legacy", "synthetic"]);
export const RepositoryReadOriginSchema = Schema.Literals(["direct_seed", "search_lead"]);
export type RepositoryReadOrigin = Schema.Schema.Type<typeof RepositoryReadOriginSchema>;

export const SourceObservationSchema = mutableStruct({
  id: Schema.NonEmptyString,
  kind: SourceObservationKindSchema,
  repo: optional(Schema.String),
  url: optional(Schema.String),
  issueState: optional(Schema.Literals(["open", "closed"])),
  path: optional(Schema.String),
  requestedRevision: optional(Schema.String),
  resolvedRevision: optional(Schema.String),
  revisionStatus: RevisionStatusSchema,
  excerpt: optional(Schema.String),
  startLine: optional(Integer.check(Schema.isGreaterThanOrEqualTo(1))),
  endLine: optional(Integer.check(Schema.isGreaterThanOrEqualTo(1))),
  retrievedAt: Schema.String,
  contentHash: optional(Schema.String),
  provider: optional(EvidenceProviderNameSchema),
  retrievalMethod: Schema.NonEmptyString,
  readStatus: ObservationReadStatusSchema,
  readOrigin: optional(RepositoryReadOriginSchema),
  offsetStart: optional(Integer.check(Schema.isGreaterThanOrEqualTo(0))),
  offsetSemantics: optional(Schema.String),
  truncationNotice: optional(Schema.String),
  origin: ObservationOriginSchema,
  redacted: optional(Schema.Boolean),
  redactionNotes: optional(mutableArray(Schema.String)),
  anchor: optional(EvidenceAnchorSchema),
});
export type SourceObservation = Schema.Schema.Type<typeof SourceObservationSchema>;

export const ClaimStatusSchema = Schema.Literals(["supported", "partial", "unsupported", "contradicted", "not_assessed"]);
export const ClaimAssessmentMethodSchema = Schema.Literals([
  "exact_source_quotation", "dependency_declaration", "config_value", "workflow_command",
]);
export const AssessorOriginSchema = Schema.Literals(["engine", "external", "legacy"]);
export const ClaimEvidenceOriginSchema = Schema.Literals(["live", "synthetic"]);

/** Which brief fact a claim asserts, as data: coverage never parses a claim id. */
export const ClaimFactRefSchema = mutableStruct({
  questionId: Schema.NonEmptyString,
  obligationIndex: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  factIndex: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  kind: Schema.Literals(["dependency", "config", "workflow", "quotation"]),
});
export type ClaimFactRef = Schema.Schema.Type<typeof ClaimFactRefSchema>;

export const ClaimAssessmentSchema = mutableStruct({
  claimId: Schema.NonEmptyString,
  questionId: Schema.NonEmptyString,
  fact: optional(ClaimFactRefSchema),
  subject: mutableStruct({ repo: Schema.NonEmptyString, revision: optional(Schema.String) }),
  assertion: Schema.NonEmptyString,
  requiredObservationIds: mutableArray(Schema.String),
  status: ClaimStatusSchema,
  method: ClaimAssessmentMethodSchema,
  assessorOrigin: AssessorOriginSchema,
  evidenceOrigin: optional(ClaimEvidenceOriginSchema),
  evidencePolicyVersion: EvidencePolicyVersionSchema,
  rationale: Schema.String,
  remainingObligations: mutableArray(Schema.String),
  limitations: mutableArray(Schema.String),
});
export type ClaimAssessment = Schema.Schema.Type<typeof ClaimAssessmentSchema>;

export const QuestionCoverageStatusSchema = Schema.Literals(["satisfied", "partial", "unresolved", "not_attempted"]);
export const QuestionCoverageSchema = mutableStruct({
  questionId: Schema.NonEmptyString,
  status: QuestionCoverageStatusSchema,
  supportedClaimIds: mutableArray(Schema.String),
  partialClaimIds: mutableArray(Schema.String),
  contradictedClaimIds: mutableArray(Schema.String),
  unsatisfiedObligations: mutableArray(Schema.String),
  candidateGaps: optional(mutableArray(mutableStruct({
    repo: Schema.NonEmptyString,
    obligationIndex: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    factIndex: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  }))),
  uninspectedCandidates: mutableArray(Schema.String),
  unavailableSources: mutableArray(Schema.String),
  suggestedNextActions: mutableArray(Schema.String),
});
export type QuestionCoverage = Schema.Schema.Type<typeof QuestionCoverageSchema>;

export const RunOutcomeStatusSchema = Schema.Literals(["complete", "partial", "inconclusive", "needs_input", "failed"]);
export const RunOutcomeSchema = mutableStruct({ status: RunOutcomeStatusSchema, reasons: mutableArray(Schema.String) });
export type RunOutcome = Schema.Schema.Type<typeof RunOutcomeSchema>;

export const CandidateStateSchema = mutableStruct({
  repo: Schema.NonEmptyString,
  state: Schema.Literals(["uninspected", "inspected", "eligible", "ineligible", "unavailable"]),
  reason: optional(Schema.String),
});
export type CandidateState = Schema.Schema.Type<typeof CandidateStateSchema>;
