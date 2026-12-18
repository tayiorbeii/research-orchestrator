import { Schema } from "effect";
import { mutableArray, mutableStruct, optional, withDefault } from "./schemaHelpers.js";
import { EvidenceAnchorSchema } from "./evidenceAnchor.js";

/** Mirrors schemas/plan_artifact.schema.json. */
export const PlanArtifactSchema = mutableStruct({
  feature: Schema.NonEmptyString,
  summary: optional(Schema.String),
  files: mutableArray(
    mutableStruct({
      path: Schema.NonEmptyString,
      role: Schema.NonEmptyString,
      action: optional(Schema.Literals(["create", "modify", "inspect", "delete"])),
    }),
  ),
  implementationSteps: mutableArray(Schema.String),
  environmentVariables: withDefault(mutableArray(Schema.String), []),
  tests: withDefault(mutableArray(Schema.String), []),
  risks: withDefault(mutableArray(Schema.String), []),
  evidence: mutableArray(EvidenceAnchorSchema),
});
export type PlanArtifact = Schema.Schema.Type<typeof PlanArtifactSchema>;
