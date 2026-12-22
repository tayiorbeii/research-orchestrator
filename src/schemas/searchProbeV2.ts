import { Schema } from "effect";
import { Integer, JsNumber, mutableArray, mutableStruct, optional, withCrossFieldIssues } from "./schemaHelpers.js";
import { CodeSearchScopeSchema } from "./searchProbe.js";
import { SourceObservationKindSchema } from "./researchContracts.js";

export const SearchProbePurposeSchema = Schema.Literals(["discovery", "source_location", "candidate_check"]);
export const SearchProbeV2Schema = mutableStruct({
  id: Schema.NonEmptyString,
  questionIds: mutableArray(Schema.NonEmptyString),
  mechanismIds: mutableArray(Schema.NonEmptyString),
  termIds: mutableArray(Schema.NonEmptyString),
  purpose: SearchProbePurposeSchema,
  intent: Schema.NonEmptyString,
  providerQuery: Schema.NonEmptyString,
  codeScope: optional(CodeSearchScopeSchema),
  providerArgs: Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)),
  expectedSourceKinds: mutableArray(SourceObservationKindSchema),
  expectedPaths: mutableArray(Schema.String),
  capabilityVersion: optional(Schema.String),
  rationale: Schema.NonEmptyString,
  alternativesLeftOpen: mutableArray(Schema.String),
  predecessorProbeIds: mutableArray(Schema.String),
  refinementReason: optional(Schema.Literals(["ambiguous_terms", "incidental_matches", "empty_scoped_result", "unsupported_qualifier", "new_term_observed"])),
});
export type SearchProbeV2 = Schema.Schema.Type<typeof SearchProbeV2Schema>;

const BoundedCount = Integer.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const HttpStatus = Integer.check(Schema.isBetween({ minimum: 100, maximum: 599 }));

export const SearchCodeReceiptSchema = mutableStruct({
  requestCount: Integer.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  httpStatus: optional(HttpStatus),
  sourceHttpStatus: optional(HttpStatus),
  cache: optional(Schema.Literals(["fresh", "revalidated"])),
  complete: optional(Schema.Boolean),
  rawCount: optional(BoundedCount),
  totalCount: optional(BoundedCount),
  exactMismatch: optional(Schema.Boolean),
  visibilityLimited: optional(Schema.Boolean),
  publicLeadCount: optional(BoundedCount),
  resetsAt: optional(BoundedCount),
  retryAfterMs: optional(BoundedCount),
});
export type SearchCodeReceipt = Schema.Schema.Type<typeof SearchCodeReceiptSchema>;

const ProbeOutcomeBaseSchema = mutableStruct({
  probeId: Schema.NonEmptyString,
  status: Schema.Literals(["not_attempted", "succeeded", "failed"]),
  resultClass: optional(Schema.Literals(["empty", "relevant_leads", "noisy", "pagination_limit", "scoped_mismatch", "visibility_limited"])),
  basis: optional(Schema.String),
  errorClass: optional(Schema.String),
  failureKind: optional(Schema.Literals(["transport_failure", "access_denied", "rate_limited", "pagination_limit", "malformed_response"])),
  truncated: optional(Schema.Boolean),
  resultIds: mutableArray(Schema.String),
  queryUnits: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  requestCount: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  searchReceipt: optional(SearchCodeReceiptSchema),
  durationMs: optional(JsNumber.check(Schema.isGreaterThanOrEqualTo(0))),
  reason: optional(Schema.String),
  predecessorProbeIds: mutableArray(Schema.String),
});

export const ProbeOutcomeSchema = withCrossFieldIssues(ProbeOutcomeBaseSchema, (outcome) => {
  const issues: Schema.FilterIssue[] = [];
  if (outcome.status === "succeeded" && (!outcome.resultClass || !outcome.basis)) {
    issues.push({ path: ["basis"], issue: "Successful outcomes require a result class and its basis." });
  }
  if (outcome.status !== "succeeded" && outcome.resultClass !== undefined) {
    issues.push({ path: ["resultClass"], issue: "Only successful outcomes have a result class." });
  }
  return issues;
});
export type ProbeOutcome = Schema.Schema.Type<typeof ProbeOutcomeSchema>;

export const BudgetLedgerSchema = mutableStruct({
  limits: mutableStruct({
    maxQuestions: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    queryUnits: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    reconnaissanceReads: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    fileReads: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    fileReadsPerRepo: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    refinementRounds: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    refinementProbes: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    deadlineMs: Integer.check(Schema.isGreaterThan(0)),
  }),
  consumed: mutableStruct({
    queryUnits: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    rpcCount: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    /** Metadata RPCs counted in rpcCount but not governed by another read budget. */
    unbudgetedMetadataCalls: optional(Integer.check(Schema.isGreaterThanOrEqualTo(0))),
    metadataCallBreakdown: optional(Schema.Record(Schema.String, Schema.mutableKey(Integer.check(Schema.isGreaterThanOrEqualTo(0))))),
    reconnaissanceReads: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    fileReads: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    fileReadsByRepo: Schema.Record(Schema.String, Schema.mutableKey(Integer.check(Schema.isGreaterThanOrEqualTo(0)))),
    refinementRounds: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
    refinementProbes: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  reserved: optional(mutableStruct({ queryUnits: Integer.check(Schema.isGreaterThanOrEqualTo(0)) })),
  startedAt: optional(Schema.String),
  deadlineAt: optional(Schema.String),
  elapsedMs: optional(JsNumber.check(Schema.isGreaterThanOrEqualTo(0))),
  cancelled: Schema.Boolean,
  exhaustion: optional(mutableStruct({
    questions: mutableArray(mutableStruct({ questionId: Schema.String, reason: Schema.String })),
    repositories: mutableArray(mutableStruct({ repo: Schema.String, reason: Schema.String })),
    referencedFiles: mutableArray(mutableStruct({ repo: Schema.String, path: Schema.String, reason: Schema.String })),
  })),
});
export type BudgetLedger = Schema.Schema.Type<typeof BudgetLedgerSchema>;

export const DEFAULT_BUDGET_LEDGER_LIMITS = Object.freeze({
  maxQuestions: 6,
  queryUnits: 16,
  reconnaissanceReads: 4,
  fileReads: 48,
  fileReadsPerRepo: 12,
  refinementRounds: 1,
  refinementProbes: 4,
  deadlineMs: 60_000,
});

export const CompileFailureSchema = mutableStruct({
  questionId: Schema.NonEmptyString,
  qualifier: Schema.NonEmptyString,
  reason: Schema.NonEmptyString,
  degraded: Schema.Boolean,
  /** The usable probe a degraded compile produced; absent for true failures. */
  probeId: optional(Schema.NonEmptyString),
});
export type CompileFailure = Schema.Schema.Type<typeof CompileFailureSchema>;
