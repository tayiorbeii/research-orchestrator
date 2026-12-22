import { Schema } from "effect";
import { mutableArray, mutableStruct, optional, withDefault } from "./schemaHelpers.js";

export const SearchProbeKindSchema = Schema.Literals([
  "high_precision",
  "recall",
  "path_targeted",
  "repo_search",
]);
export type SearchProbeKind = Schema.Schema.Type<typeof SearchProbeKindSchema>;

export const CodeSearchQualifierSchema = Schema.Literals(["language", "path", "filename", "extension", "repo", "org"]);

export const CodeSearchScopeSchema = mutableStruct({
  text: Schema.NonEmptyString,
  qualifiers: mutableArray(mutableStruct({ name: CodeSearchQualifierSchema, value: Schema.NonEmptyString })),
  exactPath: optional(Schema.NonEmptyString),
});
export type CodeSearchScope = Schema.Schema.Type<typeof CodeSearchScopeSchema>;

export const SearchProbeSchema = mutableStruct({
  id: Schema.NonEmptyString,
  kind: SearchProbeKindSchema,
  query: Schema.NonEmptyString,
  rationale: Schema.String,
  codeScope: optional(CodeSearchScopeSchema),
  expectedSignals: withDefault(mutableArray(Schema.String), []),
});
export type SearchProbe = Schema.Schema.Type<typeof SearchProbeSchema>;
