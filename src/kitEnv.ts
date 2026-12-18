import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const kitRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Load the kit's own `.env` (kit root, next to package.json) so the CLI works
 * when invoked from any cwd — the documented workflow runs it from the
 * caller's project root, where a plain dotenv-from-cwd would never find it.
 *
 * - Values never override variables already set in the process environment.
 * - Relative paths in *_BRIDGE values are resolved against the kit root, since
 *   the shipped .env uses `./dist/...` paths that only make sense there.
 */
export function loadKitEnv(root = kitRoot, env = process.env): "missing" | "placeholder" | "configured" {
  let configured = false;
  let placeholder = false;
  try {
    const envPath = resolve(root, ".env");
    const contents = readFileSync(envPath, "utf8");
    try {
      placeholder = contents.trim() === readFileSync(resolve(root, ".env.example"), "utf8").trim();
    } catch {
      // Installed packages may omit the example.
    }
    for (const rawLine of contents.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      // The shipped stdio defaults can work with gh alone. Classify the
      // file independently of the live probe and ignore commented examples.
      if (/^(?:GH_TOKEN$|GITHUB_TOKEN$|RESEARCH_DEEPWIKI_BRIDGE$)/.test(key)) {
        if (!value || /^(?:replace[-_]|your[-_]|placeholder|changeme|<)/i.test(value)) {
          placeholder = true;
          continue;
        }
        configured = true;
      }
      if (key.endsWith("_BRIDGE") && value && !isAbsolute(value)) {
        value = resolve(root, value);
      }
      if (!(key in env)) env[key] = value;
    }
  } catch {
    return "missing";
  }
  return configured && !placeholder ? "configured" : "placeholder";
}
