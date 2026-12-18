import { Schema } from "effect";
import { JsNumber, mutableArray, mutableStruct, optional } from "./schemaHelpers.js";
import { EvidenceAnchorSchema } from "./evidenceAnchor.js";

export const SignalSourceSchema = Schema.Literals([
  "metadata",
  "search",
  "file",
  "deepwiki",
  "human",
  "mock",
]);
export type SignalSource = Schema.Schema.Type<typeof SignalSourceSchema>;

export const SignalSchema = mutableStruct({
  key: Schema.NonEmptyString,
  label: Schema.String,
  weight: optional(JsNumber),
  source: SignalSourceSchema,
  evidence: optional(mutableArray(EvidenceAnchorSchema)),
  confidence: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
});
export type Signal = Schema.Schema.Type<typeof SignalSchema>;

/** Mirrors schemas/candidate_repo.schema.json. */
export const CandidateRepoSchema = mutableStruct({
  repo: Schema.NonEmptyString,
  owner: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  defaultBranch: optional(Schema.String),
  url: optional(Schema.String),
  archived: optional(Schema.Boolean),
  stars: optional(JsNumber),
  pushedAt: optional(Schema.String),
  discoveredBy: mutableArray(Schema.String),
  matchedPaths: mutableArray(Schema.String),
  candidateSignals: mutableArray(SignalSchema),
  raw: optional(Schema.Unknown),
});
export type CandidateRepo = Schema.Schema.Type<typeof CandidateRepoSchema>;
