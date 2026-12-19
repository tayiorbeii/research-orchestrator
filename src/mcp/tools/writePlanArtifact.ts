import { FileResearchCache } from "../../cache/FileResearchCache.js";
import { resolveCacheDir } from "../../cache/cacheDir.js";
import { writePlanArtifact as write } from "../../core/contracts/writePlanArtifact.js";

export { writePlanArtifactInputSchema, downgradeInlineRun, type WritePlanArtifactInput } from "../../core/contracts/writePlanArtifact.js";

export function writePlanArtifact(input: unknown, cacheDir?: string) {
  return write(input, new FileResearchCache(resolveCacheDir(cacheDir)));
}
