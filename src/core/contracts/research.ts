import { Effect, Schema } from "effect";
import { defineContract, implement } from "../../capability/index.js";
import { writeArtifacts, deriveRunStatus } from "../writeArtifacts.js";
import { EvidenceProviderPort } from "../ports/EvidenceProvider.js";
import { ResearchRuntimePort } from "../ports/ResearchRuntime.js";
import { planResearch, planResearchInputSchema } from "./planResearch.js";
import { findImplementations, findImplementationsInputSchema } from "./findImplementations.js";
import { scoreRepos, scoreReposInputSchema } from "./scoreRepos.js";
import { writePlanArtifact, writePlanArtifactInputSchema } from "./writePlanArtifact.js";
import { attempt, jsonOutput, capabilityFailure, capabilityFailureSchema } from "./failure.js";

const output = Schema.Record(Schema.String, Schema.Unknown);
const failure = capabilityFailureSchema;

export const planCapability = implement(defineContract("research.plan", {
  description: "Draft, validate, or revise a research brief.",
  input: planResearchInputSchema, output, failure,
  annotations: { readOnly: true },
}), (input) => attempt(() => planResearch(input)).pipe(Effect.map(jsonOutput)));

export const findCapability = implement(defineContract("research.find", {
  description: "Find, score, and prove repositories that address a goal or research brief.",
  input: findImplementationsInputSchema, output, failure,
  annotations: { openWorld: true },
}), (input) => Effect.gen(function* () {
  const runtime = yield* ResearchRuntimePort;
  const injected = yield* EvidenceProviderPort;
  const cancellation = new AbortController();
  const { signal } = cancellation;
  const provider = injected ?? (yield* runtime.evidence({ ...input, signal }).pipe(Effect.mapError(capabilityFailure)));
  let run: ReturnType<typeof findImplementations> | undefined;
  return yield* attempt(() => {
    run = findImplementations(input, {
      provider, runs: runtime.runs, noCache: runtime.noCache, onBudgets: runtime.onBudgets, signal,
      ...runtime.findQuota?.(provider),
    });
    return run;
  }).pipe(
    Effect.onInterrupt(() => Effect.promise(async () => {
      cancellation.abort();
      // Let the request release any unused reservation before SQLite closes.
      await run?.catch(() => {});
    })),
    Effect.map(jsonOutput),
  );
}).pipe(Effect.scoped));

export const artifactsCapability = implement(defineContract("research.artifacts", {
  description: "Render artifacts for a cached research run.",
  input: Schema.Struct({ runId: Schema.NonEmptyString, outDir: Schema.NonEmptyString }), output, failure,
}), (input) => Effect.gen(function* () {
  const runtime = yield* ResearchRuntimePort;
  return yield* attempt(async () => {
    const run = await runtime.runs.loadRun(input.runId);
    return { runId: run.id, artifacts: await writeArtifacts(run, input.outDir), ...deriveRunStatus(run, []) };
  }, "The cached run could not be rendered.");
}));

export const scoreReposCapability = implement(defineContract("research.scoreRepos", {
  description: "Score existing repositories against a feature spec and optional evidence.",
  input: scoreReposInputSchema, output, failure,
  annotations: { readOnly: true, idempotent: true },
}), (input) => attempt(() => scoreRepos(input)).pipe(Effect.map(jsonOutput)));

export const writePlanArtifactCapability = implement(defineContract("research.writePlanArtifact", {
  description: "Write planning artifacts from a cached or inline research run.",
  input: writePlanArtifactInputSchema, output, failure,
}), (input) => Effect.gen(function* () {
  const runtime = yield* ResearchRuntimePort;
  return yield* attempt(() => writePlanArtifact(input, runtime.runs), "The planning artifacts could not be written.").pipe(Effect.map(jsonOutput));
}));
