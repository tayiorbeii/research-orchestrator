import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep, win32 } from "node:path";

const directoryName = "research-orchestrator";

function isAbsoluteWindowsRoot(path: string): boolean {
  // A leading slash alone is rooted on Windows but depends on the current drive.
  return win32.isAbsolute(path) && win32.parse(path).root.length > 1;
}

export function resolveCacheDir(
  explicit?: string,
  env = process.env,
  platform = process.platform,
  home?: string,
): string {
  try {
    const override = explicit || env.RESEARCH_ORCHESTRATOR_CACHE_DIR;
    if (override) return resolve(override);
    const xdg = env.XDG_CACHE_HOME;
    if (platform === "win32") {
      if (xdg && isAbsoluteWindowsRoot(xdg)) return win32.resolve(xdg, directoryName);
      const appdata = env.LOCALAPPDATA;
      if (appdata && isAbsoluteWindowsRoot(appdata)) return win32.resolve(appdata, directoryName);
    } else if (xdg && isAbsolute(xdg)) {
      return resolve(xdg, directoryName);
    }
    const homeDir = home ?? homedir();
    if (homeDir) {
      if (platform === "darwin") return resolve(homeDir, "Library", "Caches", directoryName);
      const resolveHome = platform === "win32" ? win32.resolve : resolve;
      return resolveHome(homeDir, ".cache", directoryName);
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
