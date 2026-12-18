// Vendored from joelhooks/rat-stack@0cde58b98005e67637f2c1c0d303ea5094d14458 (MIT).
import { Predicate, Schema } from "effect";
import type { JsonSchema } from "effect";

import type { InputSchema } from "./contract.js";

export const inputJsonSchemaOf = (
  input: InputSchema,
  strict = true
): JsonSchema.JsonSchema => {
  // Tool.getJsonSchemaFromSchema in Effect 4.2.1 cannot forward this option.
  const document = Schema.toJsonSchemaDocument(input, {
    onExcessProperty: strict ? "error" : "ignore",
  });
  const schema = Object.keys(document.definitions).length === 0
    ? document.schema
    : { ...document.schema, $defs: document.definitions };

  if (Object.keys(input.fields).length !== 0) {
    return schema;
  }

  const { not: nullGuard, ...withoutGuard } = schema;

  const base =
    Predicate.isObject(nullGuard) &&
    Object.keys(nullGuard).length === 1 &&
    "type" in nullGuard &&
    nullGuard.type === "null"
      ? withoutGuard
      : schema;

  return {
    ...base,
    properties: {},
    type: "object",
    ...(strict ? { additionalProperties: false } : {}),
  };
};
