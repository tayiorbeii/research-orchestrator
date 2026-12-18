import { Schema } from "effect";
import { Integer, mutableStruct, optional } from "./schemaHelpers.js";

export const EvidenceProviderNameSchema = Schema.Literals([
  "octocode",
  "github",
  "deepwiki",
  "local",
  "mock",
]);
export type EvidenceProviderName = Schema.Schema.Type<typeof EvidenceProviderNameSchema>;

export const ProofLevelSchema = Schema.Literals(["candidate", "partial", "proved"]);
export type ProofLevel = Schema.Schema.Type<typeof ProofLevelSchema>;

export const EvidencePolicyVersionSchema = Schema.Literals([
  "phase1_exact_quotation_v1",
  "phase2_claim_evidence_v2",
  "legacy_unvalidated",
]);
export const EvidenceSupportMethodSchema = Schema.Literals(["exact_source_quotation"]);

/** Mirrors schemas/evidence_anchor.schema.json. */
export const EvidenceAnchorSchema = mutableStruct({
  id: Schema.NonEmptyString,
  provider: EvidenceProviderNameSchema,
  repo: optional(Schema.String),
  ref: optional(Schema.String),
  path: Schema.NonEmptyString,
  startLine: optional(Integer.check(Schema.isGreaterThanOrEqualTo(1))),
  endLine: optional(Integer.check(Schema.isGreaterThanOrEqualTo(1))),
  matchText: optional(Schema.String),
  matchedSignal: optional(Schema.String),
  url: optional(Schema.String),
  role: Schema.NonEmptyString,
  proofLevel: ProofLevelSchema,
  evidencePolicyVersion: optional(EvidencePolicyVersionSchema),
  supportMethod: optional(EvidenceSupportMethodSchema),
});
export type EvidenceAnchor = Schema.Schema.Type<typeof EvidenceAnchorSchema>;
