import { Effect } from "effect";
import { FileResearchCache } from "../../cache/FileResearchCache.js";
import { resolveCacheDir } from "../../cache/cacheDir.js";
import { findImplementations as find, findImplementationsInputSchema, type FindDependencies } from "../../core/contracts/findImplementations.js";
import { ResearchError } from "../../core/errors.js";
import type { EvidenceOptions } from "../../core/ports/ResearchRuntime.js";
import { decodeStrictSync } from "../../schemas/schemaHelpers.js";
import { evidenceProviderEffect, findQuotaHooks, resolveManagedEvidenceProvider, type LiveLayerOptions } from "../../surfaces/layers.js";

export { findImplementationsBaseInputSchema, findImplementationsInputSchema, type FindImplementationsInput } from "../../core/contracts/findImplementations.js";

export async function resolveProvider(mode?: string) {
  const selected = mode === undefined ? "github" : mode;
  if (selected !== "mock" && selected !== "github" && selected !== "gh") {
    throw new ResearchError(
      "invalid_mode",
      `Unsupported evidence provider mode '${selected}' (expected mock | github | gh).`,
      { recoverable: false, suggestedAction: "Pass mode 'github', 'gh', or 'mock'." },
    );
  }
  return Effect.runPromise(Effect.scoped(evidenceProviderEffect({ mode: selected }, false)));
}

export async function findImplementations(
  input: unknown,
  deps: Partial<Pick<FindDependencies, "executeBrief" | "draftBriefFromGoal" | "validateBrief">> = {},
  options: LiveLayerOptions & Pick<EvidenceOptions, "signal"> = {},
) {
  const parsed = decodeStrictSync(findImplementationsInputSchema, input);
  const cacheDir = resolveCacheDir(options.cacheDir);
  const providerOptions: EvidenceOptions = { mode: parsed.mode, noCache: parsed.noCache ?? options.noCache };
  const managed = await resolveManagedEvidenceProvider({ ...options, ...providerOptions, cacheDir });
  try {
    return await find(parsed, {
      ...deps, provider: managed.provider, runs: new FileResearchCache(cacheDir), noCache: options.noCache, signal: options.signal,
      ...findQuotaHooks(managed.provider),
    });
  } finally {
    await managed.close();
  }
}
