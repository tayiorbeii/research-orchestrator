import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { resolveCacheDir } from "../src/cache/cacheDir.js";

const root = process.env.RESEARCH_ORCHESTRATOR_CACHE_DIR!;
const home = join(root, "home");
const appdata = join(root, "appdata");
const xdg = join(root, "xdg");
const override = join(root, "override");
const env = { RESEARCH_ORCHESTRATOR_CACHE_DIR: override, XDG_CACHE_HOME: xdg, LOCALAPPDATA: appdata };
const windowsHome = "C:\\Users\\example";
const windowsAppdata = "D:\\appdata";

it("resolves an explicit path against cwd ahead of the environment", () => {
  expect(resolveCacheDir("custom-cache", env, "win32", home)).toBe(resolve("custom-cache"));
});

it("prefers the cache override over XDG and the platform default", () => {
  expect(resolveCacheDir(undefined, env, "win32", home)).toBe(override);
});

it("prefers XDG over the platform default", () => {
  expect(resolveCacheDir(undefined, { XDG_CACHE_HOME: "D:\\xdg", LOCALAPPDATA: windowsAppdata }, "win32", windowsHome))
    .toBe("D:\\xdg\\research-orchestrator");
  expect(resolveCacheDir(undefined, { XDG_CACHE_HOME: xdg }, "linux", home)).toBe(join(xdg, "research-orchestrator"));
});

it("skips relative OS cache paths and continues to the next default", () => {
  expect(resolveCacheDir(undefined, { XDG_CACHE_HOME: "relative", LOCALAPPDATA: windowsAppdata }, "win32", windowsHome))
    .toBe("D:\\appdata\\research-orchestrator");
  expect(resolveCacheDir(undefined, { XDG_CACHE_HOME: "relative", LOCALAPPDATA: "relative" }, "win32", windowsHome))
    .toBe("C:\\Users\\example\\.cache\\research-orchestrator");
  expect(resolveCacheDir(undefined, { XDG_CACHE_HOME: "relative" }, "darwin", home))
    .toBe(join(home, "Library", "Caches", "research-orchestrator"));
  expect(resolveCacheDir(undefined, { ...env, RESEARCH_ORCHESTRATOR_CACHE_DIR: "relative" }, "darwin", home))
    .toBe(resolve("relative"));
});

it("requires drive-qualified or UNC Windows OS cache roots", () => {
  expect(resolveCacheDir(undefined, { XDG_CACHE_HOME: "\\cache", LOCALAPPDATA: windowsAppdata }, "win32", windowsHome))
    .toBe("D:\\appdata\\research-orchestrator");
  expect(resolveCacheDir(undefined, { XDG_CACHE_HOME: "C:cache", LOCALAPPDATA: "\\cache" }, "win32", windowsHome))
    .toBe("C:\\Users\\example\\.cache\\research-orchestrator");
  expect(resolveCacheDir(undefined, { XDG_CACHE_HOME: "\\\\server\\share" }, "win32", windowsHome))
    .toBe("\\\\server\\share\\research-orchestrator");
});

it.each([
  ["darwin", {}, join(home, "Library", "Caches", "research-orchestrator")],
  ["win32", { LOCALAPPDATA: windowsAppdata }, "D:\\appdata\\research-orchestrator"],
  ["win32", {}, "C:\\Users\\example\\.cache\\research-orchestrator"],
  ["linux", { LOCALAPPDATA: appdata }, join(home, ".cache", "research-orchestrator")],
] as const)("selects the platform default on %s", (platform, variables, expected) => {
  expect(resolveCacheDir(undefined, variables, platform, platform === "win32" ? windowsHome : home)).toBe(expected);
});

it("falls back to a temporary directory when home is empty", () => {
  expect(resolveCacheDir(undefined, {}, "darwin", "")).toBe(resolve(tmpdir(), "research-orchestrator"));
});

it("resolves the same absolute default from two working directories", () => {
  const moduleUrl = new URL("../src/cache/cacheDir.ts", import.meta.url).href;
  const script = `import { resolveCacheDir } from ${JSON.stringify(moduleUrl)};
    process.stdout.write(resolveCacheDir(undefined, { XDG_CACHE_HOME: "relative" }, "linux", process.argv[1]));`;
  const cwd1 = mkdtempSync(join(root, "first-"));
  const cwd2 = mkdtempSync(join(root, "second-"));
  for (const cwd of [cwd1, cwd2]) {
    expect(execFileSync(process.execPath, ["--input-type=module", "-e", script, home], { cwd, encoding: "utf8" }))
      .toBe(join(home, ".cache", "research-orchestrator"));
  }
});
