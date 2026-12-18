import { Schema } from "effect";
import { mutableArray, mutableStruct } from "./schemaHelpers.js";
import { SignalSchema } from "./candidateRepo.js";

export const CandidateClassSchema = Schema.Literals([
  "production",
  "reference",
  "docs",
  "template",
  "toy",
  "false_positive",
  "unknown",
]);
export type CandidateClass = Schema.Schema.Type<typeof CandidateClassSchema>;

export const NextActionSchema = Schema.Literals([
  "reject",
  "read_more",
  "deepwiki",
  "clone",
  "extract",
]);
export type NextAction = Schema.Schema.Type<typeof NextActionSchema>;

export const RejectionReasonSchema = Schema.Literals([
  "no_dependency_proof",
  "no_implementation_files",
  "docs_only",
  "toy_demo",
  "archived",
  "stale_dependency",
  "ambiguous_feature",
  "conflicting_evidence",
  "private_or_unreadable",
  "rate_limited_or_incomplete",
]);
export type RejectionReason = Schema.Schema.Type<typeof RejectionReasonSchema>;

export const ScoredCandidateSchema = mutableStruct({
  repo: Schema.NonEmptyString,
  score: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  class: CandidateClassSchema,
  positiveSignals: mutableArray(SignalSchema),
  negativeSignals: mutableArray(SignalSchema),
  missingProof: mutableArray(Schema.String),
  rejectionReasons: mutableArray(RejectionReasonSchema),
  nextAction: NextActionSchema,
});
export type ScoredCandidate = Schema.Schema.Type<typeof ScoredCandidateSchema>;
