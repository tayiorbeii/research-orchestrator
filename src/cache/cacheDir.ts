import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

const directoryName = "research-orchestrator";

export function resolveCacheDir(
  explicit?: string,
  env = process.env,
  platform = process.platform,
  home?: string,
): string {
  try {
    const override = explicit || env.RESEARCH_ORCHESTRATOR_CACHE_DIR;
    if (override) return resolve(override);
    if (env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME)) return resolve(env.XDG_CACHE_HOME, directoryName);
    if (platform === "win32" && env.LOCALAPPDATA && isAbsolute(env.LOCALAPPDATA)) {
      return resolve(env.LOCALAPPDATA, directoryName);
    }
    const homeDir = home ?? homedir();
    if (homeDir) {
      return platform === "darwin"
        ? resolve(homeDir, "Library", "Caches", directoryName)
        : resolve(homeDir, ".cache", directoryName);
    }
  } catch {
    // Home or cwd can be unavailable, for example when the working directory was removed.
  }
  try {
    return resolve(tmpdir(), directoryName);
  } catch {
    return join(sep, directoryName);
  }
}
