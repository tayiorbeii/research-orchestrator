import { FileResearchCache } from "../../cache/FileResearchCache.js";
import { findImplementations as find, findImplementationsInputSchema, type FindDependencies } from "../../core/contracts/findImplementations.js";
import type { EvidenceOptions } from "../../core/ports/ResearchRuntime.js";
import { decodeStrictSync } from "../../schemas/schemaHelpers.js";
import { resolveManagedEvidenceProvider, type LiveLayerOptions } from "../../surfaces/layers.js";

export { findImplementationsBaseInputSchema, findImplementationsInputSchema, type FindImplementationsInput } from "../../core/contracts/findImplementations.js";

export async function resolveProvider(mode: string | undefined, options: { pinRevisions?: boolean } = {}) {
  const selected = mode === "octocode" || mode === "github" || mode === "gh" || mode === "hybrid" ? mode : "mock";
  const managed = await resolveManagedEvidenceProvider({ ...options, mode: selected, noCache: true });
  await managed.close();
  return managed.provider;
}

export async function findImplementations(
  input: unknown,
  deps: Partial<Pick<FindDependencies, "executeBrief" | "draftBriefFromGoal" | "validateBrief">> = {},
  options: LiveLayerOptions = {},
) {
  const parsed = decodeStrictSync(findImplementationsInputSchema, input);
  const providerOptions: EvidenceOptions = { mode: parsed.mode, pinRevisions: parsed.pinRevisions, noCache: parsed.noCache ?? options.noCache };
  const managed = await resolveManagedEvidenceProvider({ ...options, ...providerOptions });
  try {
    return await find(parsed, { ...deps, provider: managed.provider, runs: new FileResearchCache(options.cacheDir), noCache: options.noCache });
  } finally {
    await managed.close();
  }
}
