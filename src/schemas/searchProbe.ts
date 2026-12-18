import { Schema } from "effect";
import { mutableArray, mutableStruct, withDefault } from "./schemaHelpers.js";

export const SearchProbeKindSchema = Schema.Literals([
  "high_precision",
  "recall",
  "path_targeted",
  "repo_search",
]);
export type SearchProbeKind = Schema.Schema.Type<typeof SearchProbeKindSchema>;

export const SearchProbeSchema = mutableStruct({
  id: Schema.NonEmptyString,
  kind: SearchProbeKindSchema,
  query: Schema.NonEmptyString,
  rationale: Schema.String,
  expectedSignals: withDefault(mutableArray(Schema.String), []),
});
export type SearchProbe = Schema.Schema.Type<typeof SearchProbeSchema>;
