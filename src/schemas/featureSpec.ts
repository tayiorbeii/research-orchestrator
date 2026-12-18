import { Schema } from "effect";
import { mutableArray, mutableStruct, withDefault } from "./schemaHelpers.js";

export const ProofRequirementSchema = mutableStruct({
  key: Schema.NonEmptyString,
  description: Schema.String,
  required: Schema.Boolean,
  signals: withDefault(mutableArray(Schema.String), []),
});
export type ProofRequirement = Schema.Schema.Type<typeof ProofRequirementSchema>;

/**
 * Mirrors schemas/feature_spec.schema.json.
 * Required: featureKey, goal, feature, stack, requiredConcepts, proofRequirements.
 */
export const FeatureSpecSchema = mutableStruct({
  featureKey: Schema.NonEmptyString,
  goal: Schema.NonEmptyString,
  feature: Schema.NonEmptyString,
  goalKind: withDefault(Schema.Literals(["application", "research"]), "application"),
  stack: mutableArray(Schema.String),
  libraries: withDefault(mutableArray(Schema.String), []),
  providers: withDefault(mutableArray(Schema.String), []),
  mustHave: withDefault(mutableArray(Schema.String), []),
  shouldHave: withDefault(mutableArray(Schema.String), []),
  exclude: withDefault(mutableArray(Schema.String), []),
  requiredConcepts: mutableArray(Schema.String),
  likelyFiles: withDefault(mutableArray(Schema.String), []),
  proofRequirements: mutableArray(ProofRequirementSchema),
});
export type FeatureSpec = Schema.Schema.Type<typeof FeatureSpecSchema>;
