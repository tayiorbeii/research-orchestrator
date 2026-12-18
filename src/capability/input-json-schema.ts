// Vendored from joelhooks/rat-stack@0cde58b98005e67637f2c1c0d303ea5094d14458 (MIT).
import { Schema } from "effect";
import type { JsonSchema } from "effect";

import type { InputSchema } from "./contract.js";
import { strictToolInputSchema } from "./tool-input-schema.js";

function normalizeEmptyObjectJsonSchema(
  node: JsonSchema.JsonSchema,
  strict: boolean
): JsonSchema.JsonSchema {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return node;
  }

  const record = { ...node } as Record<string, unknown>;
  for (const key of ["properties", "$defs", "definitions"] as const) {
    const group = record[key];
    if (group && typeof group === "object" && !Array.isArray(group)) {
      record[key] = Object.fromEntries(
        Object.entries(group).map(([k, child]) => [
          k,
          normalizeEmptyObjectJsonSchema(child as JsonSchema.JsonSchema, strict),
        ])
      );
    }
  }
  if (record.items && typeof record.items === "object" && !Array.isArray(record.items)) {
    record.items = normalizeEmptyObjectJsonSchema(record.items as JsonSchema.JsonSchema, strict);
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const list = record[key];
    if (Array.isArray(list)) {
      record[key] = list.map((child) =>
        normalizeEmptyObjectJsonSchema(child as JsonSchema.JsonSchema, strict)
      );
    }
  }

  if (strict && record.type === "object" && record.additionalProperties === false && !("properties" in record)) {
    record.properties = {};
  }

  return record as JsonSchema.JsonSchema;
}

export const inputJsonSchemaOf = (
  input: InputSchema,
  strict = true
): JsonSchema.JsonSchema => {
  // Tool.getJsonSchemaFromSchema in Effect 4.2.1 cannot forward this option.
  const effectiveInput = strictToolInputSchema(input, strict);
  const document = Schema.toJsonSchemaDocument(effectiveInput, {
    onExcessProperty: strict ? "error" : "ignore",
  });
  const schema = Object.keys(document.definitions).length === 0
    ? document.schema
    : { ...document.schema, $defs: document.definitions };

  return normalizeEmptyObjectJsonSchema(schema, strict);
};
