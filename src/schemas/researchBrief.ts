import { Schema } from "effect";
import { Integer, mutableArray, mutableStruct, optional, strictMutableStruct, strictSchema, withCrossFieldIssues } from "./schemaHelpers.js";
import { SourceObservationKindSchema } from "./researchContracts.js";

export const ResearchIntentHintSchema = Schema.Literals(["library_usage", "implementation_behavior", "architecture_pattern", "feature_exploration"]);
const BriefFactUnionSchema = Schema.Union([
  mutableStruct({ kind: Schema.Literal("dependency"), packageName: Schema.NonEmptyString, constraint: optional(Schema.String), file: optional(Schema.String) }),
  mutableStruct({ kind: Schema.Literal("config"), keyPath: Schema.NonEmptyString, value: optional(Schema.Unknown), file: optional(Schema.String) }),
  mutableStruct({ kind: Schema.Literal("workflow"), command: Schema.NonEmptyString, file: optional(Schema.String) }),
  mutableStruct({ kind: Schema.Literal("quotation"), path: optional(Schema.String), signals: mutableArray(Schema.NonEmptyString).check(Schema.isMinLength(1)), claimScope: optional(Schema.Literals(["advertised", "proposed", "implemented", "tested"])) }),
]).pipe(Schema.toTaggedUnion("kind"));

export const BriefFactSchema = withCrossFieldIssues(
  BriefFactUnionSchema,
  (fact) => {
    if (fact.kind === "quotation" && fact.claimScope === "tested") {
      const path = typeof fact.path === "string" ? fact.path.trim() : "";
      if (!path || /[*?]/.test(path)) {
        return [{ path: ["path"], issue: "Tested quotations require an exact test-source path." }];
      }
    }
    return [];
  },
  { strict: true },
);
export type BriefFact = Schema.Schema.Type<typeof BriefFactSchema>;

export const BriefObligationSchema = strictMutableStruct({
  facts: mutableArray(BriefFactSchema).check(Schema.isMinLength(1)),
  combine: Schema.Literals(["all", "any"]),
  scope: Schema.Literals(["same_repository", "across_examples"]),
});
export const BriefQuestionSchema = strictMutableStruct({
  id: Schema.NonEmptyString,
  statement: Schema.NonEmptyString,
  intentHints: mutableArray(ResearchIntentHintSchema).check(Schema.isMinLength(1)),
  required: Schema.Boolean,
  answerScope: Schema.NonEmptyString,
  obligations: mutableArray(BriefObligationSchema).check(Schema.isMinLength(1)),
});

export const VocabularyTermSchema = strictMutableStruct({
  id: Schema.NonEmptyString,
  text: Schema.NonEmptyString,
  questionIds: mutableArray(Schema.NonEmptyString),
  mechanismId: optional(Schema.String),
  kind: Schema.Literals(["package", "symbol", "import_path", "config_key", "cli_token", "domain_phrase", "repository_identity"]),
  origin: Schema.Literals(["user_supplied", "local_artifact_derived", "remote_source_derived", "bundled_mapping", "planner_hypothesis"]),
  sourceRefs: optional(mutableArray(Schema.NonEmptyString)),
  canonicalTerm: optional(Schema.String),
  relation: optional(Schema.Literals(["alias", "package-for", "command-for", "config-for", "predecessor-of", "alternative-to"])),
  versions: optional(mutableArray(Schema.String)),
  languages: optional(mutableArray(Schema.String)),
  ambiguityNotes: optional(mutableArray(Schema.String)),
  proposedQualifiers: optional(mutableArray(Schema.String)),
  egress: optional(Schema.Literals(["public", "restricted"])),
  status: Schema.Literals(["proposed", "observed"]),
});
export type VocabularyTerm = Schema.Schema.Type<typeof VocabularyTermSchema>;

export const BriefMechanismSchema = strictMutableStruct({ id: Schema.NonEmptyString, description: Schema.NonEmptyString, questionIds: mutableArray(Schema.NonEmptyString) });
/** `paths` lists the files this seed is read at; without it the seed is read at every fact's path. */
export const BriefSeedSchema = strictMutableStruct({
  repo: Schema.NonEmptyString,
  origin: Schema.Literals(["user_supplied", "local_artifact_derived", "remote_source_derived", "planner_hypothesis"]),
  paths: optional(mutableArray(Schema.NonEmptyString).check(Schema.isMinLength(1))),
});
export const LookupOutcomeSchema = strictMutableStruct({
  questionId: Schema.NonEmptyString,
  sourceRef: Schema.NonEmptyString,
  status: Schema.Literals(["succeeded", "failed"]),
  termIdsGained: mutableArray(Schema.NonEmptyString),
  detail: optional(Schema.String),
});
export const LookupNeedSchema = strictMutableStruct({
  questionId: Schema.NonEmptyString,
  need: Schema.Literals(["vocabulary", "source"]),
  suggestedSourceKinds: mutableArray(SourceObservationKindSchema),
  remainingAllowance: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
});
export const BriefReadinessReasonSchema = strictMutableStruct({
  code: Schema.Literals(["missing_vocabulary", "ambiguous_target", "absent_evidence_scope", "source_access_unavailable", "too_many_questions"]),
  questionIds: optional(mutableArray(Schema.NonEmptyString)),
  detail: Schema.NonEmptyString,
});
export const BriefReadinessSchema = strictSchema(Schema.Union([
  mutableStruct({ status: Schema.Literal("ready") }),
  mutableStruct({ status: Schema.Literal("needs_input"), reasons: mutableArray(BriefReadinessReasonSchema).check(Schema.isMinLength(1)) }),
]).pipe(Schema.toTaggedUnion("status")));

export const BudgetLimitsSchema = strictMutableStruct({
  maxQuestions: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  queryUnits: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  reconnaissanceReads: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  fileReads: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  fileReadsPerRepo: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  refinementRounds: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  refinementProbes: Integer.check(Schema.isGreaterThanOrEqualTo(0)),
  deadlineMs: Integer.check(Schema.isGreaterThan(0)),
});
export type BudgetLimits = Schema.Schema.Type<typeof BudgetLimitsSchema>;

/** Default brief deadline: suits deterministic mock runs. Live runs get
 * LIVE_DEFAULT_DEADLINE_MS (core/brief/runBudgets.ts) unless the brief or the
 * operator sets another; this is a whole-run limit, not the per-call
 * RESEARCH_OCTOCODE_TIMEOUT_MS. */
export const DEFAULT_BRIEF_DEADLINE_MS = 60_000;

export const DEFAULT_BRIEF_BUDGETS: Readonly<BudgetLimits> = Object.freeze({
  maxQuestions: 6,
  queryUnits: 16,
  reconnaissanceReads: 4,
  fileReads: 48,
  fileReadsPerRepo: 12,
  refinementRounds: 1,
  refinementProbes: 4,
  deadlineMs: DEFAULT_BRIEF_DEADLINE_MS,
});

export const ResearchBriefSchema = strictMutableStruct({
  id: Schema.NonEmptyString,
  revision: Integer.check(Schema.isGreaterThan(0)),
  goal: Schema.NonEmptyString,
  questions: mutableArray(BriefQuestionSchema).check(Schema.isMinLength(1)),
  languages: optional(mutableArray(Schema.NonEmptyString)),
  ecosystems: optional(mutableArray(Schema.NonEmptyString)),
  versions: optional(mutableArray(Schema.NonEmptyString)),
  mechanisms: mutableArray(BriefMechanismSchema),
  vocabulary: mutableArray(VocabularyTermSchema),
  seeds: mutableArray(BriefSeedSchema),
  allowedSourceKinds: mutableArray(SourceObservationKindSchema).check(Schema.isMinLength(1)),
  budgets: BudgetLimitsSchema,
  readiness: BriefReadinessSchema,
  lookupOutcomes: mutableArray(LookupOutcomeSchema),
  lookupNeeds: optional(mutableArray(LookupNeedSchema)),
  lineage: optional(strictMutableStruct({ parentId: Schema.NonEmptyString, parentRevision: Integer.check(Schema.isGreaterThan(0)), submissionId: Schema.NonEmptyString })),
  egressPolicy: optional(strictMutableStruct({ allowRestrictedLocalTerms: Schema.Boolean })),
});
export type ResearchBrief = Schema.Schema.Type<typeof ResearchBriefSchema>;
