import { Effect, Schema } from "effect";
import { omitCause } from "../../capability/wire-failure.js";
import { ResearchCacheReadError } from "../ports/ResearchRuntime.js";
import { ResearchError } from "../errors.js";
import { redactLocalArtifactText } from "../redact.js";

export const capabilityFailureSchema = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  recoverable: Schema.Boolean,
  suggestedAction: Schema.optionalKey(Schema.String),
});
export type CapabilityFailure = typeof capabilityFailureSchema.Type;

export function capabilityFailure(error: unknown, fallback = "The operation could not be completed."): CapabilityFailure {
  if (error instanceof ResearchError) return sanitizeFailure(error.toJSON());
  if (error instanceof ResearchCacheReadError) {
    return sanitizeFailure({ code: error.code, message: error.message, recoverable: error.code !== "unknown_schema_version" });
  }
  return { code: "incomplete_results", message: fallback, recoverable: false };
}

export function sanitizeFailure(failure: CapabilityFailure): CapabilityFailure {
  return omitCause({
    code: failure.code,
    message: redactLocalArtifactText(failure.message),
    recoverable: failure.recoverable,
    ...(failure.suggestedAction ? { suggestedAction: redactLocalArtifactText(failure.suggestedAction) } : {}),
  }) as CapabilityFailure;
}

export const attempt = <A>(run: (signal: AbortSignal) => Promise<A>, fallback?: string) =>
  Effect.tryPromise({ try: (signal) => run(signal), catch: (error) => capabilityFailure(error, fallback) });

// Programmatic results may contain undefined properties from older adapters.
export function jsonOutput<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
