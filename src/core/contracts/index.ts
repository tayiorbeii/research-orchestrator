import { Effect, Schema } from "effect";
import { defineContract, implement, toCatalog, signatureLineOf } from "../../capability/index.js";
import { ResearchRuntimePort } from "../ports/ResearchRuntime.js";
import {
  searchCodeCapability, searchReposCapability, getFileCapability, getTreeCapability, getPrCapability,
  searchIssuesCapability, getIssueCapability, explainCapability, repoMapCapability, callGraphCapability, clearCacheCapability,
} from "./evidence.js";
import { planCapability, findCapability, artifactsCapability, scoreReposCapability, writePlanArtifactCapability } from "./research.js";
import { attempt, jsonOutput, capabilityFailureSchema } from "./failure.js";

export const doctorCapability = implement(defineContract("system.doctor", {
  description: "Check runtime and live provider readiness.",
  input: Schema.Struct({}),
  output: Schema.Struct({ ready: Schema.Boolean, lines: Schema.Array(Schema.String) }),
  failure: capabilityFailureSchema,
  annotations: { readOnly: true },
}), () => Effect.gen(function* () {
  const runtime = yield* ResearchRuntimePort;
  return yield* attempt(runtime.doctor, "Runtime diagnostics could not be completed.");
}));

export const evalCapability = implement(defineContract("system.eval", {
  description: "Evaluate the synthetic benchmark corpus and optionally write the report.",
  input: Schema.Struct({ outFile: Schema.optionalKey(Schema.NonEmptyString) }),
  output: Schema.Record(Schema.String, Schema.Unknown),
  failure: capabilityFailureSchema,
}), ({ outFile }) => Effect.gen(function* () {
  const runtime = yield* ResearchRuntimePort;
  return yield* attempt(() => runtime.eval(outFile), "The benchmark could not be completed.");
}));

export const schemaCapability = implement(defineContract("system.schema", {
  description: "Describe the available capabilities and their input/output schemas.",
  input: Schema.Struct({ view: Schema.optionalKey(Schema.Literals(["summary", "full"])) }),
  output: Schema.Struct({ version: Schema.Literal("1"), capabilities: Schema.Array(Schema.Unknown) }),
  failure: capabilityFailureSchema,
  annotations: { readOnly: true, idempotent: true },
}), ({ view = "summary" }): Effect.Effect<{ version: "1"; capabilities: readonly unknown[] }> => Effect.sync(() => {
  const catalog = toCatalog(researchCapabilities);
  if (view === "full") return jsonOutput(catalog);
  return {
    version: catalog.version,
    capabilities: catalog.capabilities.map((entry) => ({
      name: entry.name, description: entry.description, signature: signatureLineOf(entry),
    })),
  };
}));

export const researchCapabilities = [
  planCapability, findCapability, artifactsCapability, scoreReposCapability, writePlanArtifactCapability,
  searchCodeCapability, searchReposCapability, getFileCapability, getTreeCapability, getPrCapability,
  searchIssuesCapability, getIssueCapability, explainCapability, repoMapCapability, callGraphCapability,
  clearCacheCapability, doctorCapability, evalCapability, schemaCapability,
] as const;

export * from "./evidence.js";
export * from "./research.js";
export type { CapabilityFailure } from "./failure.js";
