import { mkdtempSync, mkdirSync, copyFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadKitEnv, kitRoot } from "../src/kitEnv.js";
import { inspectDoctor, runDoctor } from "../src/doctor.js";

const reset = 1_800_000_000;
const resetTime = new Date(reset * 1_000).toTimeString().slice(0, 8);
const quota = {
  resources: {
    code_search: { remaining: 2, limit: 10, reset },
    search: { remaining: 19, limit: 30, reset },
    core: { remaining: 4990, limit: 5000 },
  },
  ignored: "sentinel-quota-body",
};

const dirs: string[] = [];
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "doctor test-"));
  dirs.push(dir);
  return dir;
}

function fakeGh(authStatus: number, apiStatus = authStatus): string {
  const dir = scratch();
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
  --version) printf '%s\n' 'gh version 2.99.0 (test build)' ;;
  'auth status --hostname github.com')
    printf '%s\n' 'sentinel-account' 'sentinel-secret'
    printf '%s\n' 'sentinel-stderr' >&2
    exit ${authStatus}
    ;;
  'api --hostname github.com /user')
    exit ${apiStatus}
    ;;
  'api --hostname github.com /rate_limit')
    printf '%s\\n' '${JSON.stringify(quota)}'
    ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("kit preflight", () => {
  it("distinguishes missing, template, placeholder credentials and configured without sourcing a shell", () => {
    const dir = scratch();
    const env: NodeJS.ProcessEnv = { GH_TOKEN: "existing" };
    expect(loadKitEnv(dir, env)).toBe("missing");
    const file = join(dir, ".env");
    copyFileSync(".env.example", join(dir, ".env.example"));
    copyFileSync(".env.example", file);
    expect(loadKitEnv(dir, env)).toBe("placeholder");
    writeFileSync(file, "GITHUB_TOKEN=replace-with-your-real-github-token\n");
    expect(loadKitEnv(dir, env)).toBe("placeholder");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    writeFileSync(file, "GH_TOKEN='different'\n# GITHUB_TOKEN=placeholder\n");
    expect(loadKitEnv(dir, env)).toBe("configured");
    expect(env.GH_TOKEN).toBe("existing");
  });

  it("gives a repair command before dist exists and never installs", () => {
    const dir = scratch();
    mkdirSync(join(dir, "scripts"));
    const script = join(dir, "scripts/doctor.sh");
    copyFileSync("scripts/doctor.sh", script);
    const result = spawnSync("bash", [script], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("npm ci && npm run build");
    expect(loadKitEnv(dir, {})).toBe("missing");
  });

  it("requires Node 24+ before attempting the build check", () => {
    const dir = scratch();
    writeFileSync(join(dir, "node"), `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\n' 'v20.10.0'
else
  exit 1
fi
`, { mode: 0o755 });
    for (const [path, version] of [[dir, "v20.10.0"], ["", "missing"]]) {
      const result = spawnSync("/bin/bash", ["scripts/doctor.sh"], {
        env: { PATH: path }, encoding: "utf8",
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`Node 24+ required (found ${version})`);
      expect(result.stdout).not.toContain("Kit build missing");
    }
  });

  it("fails both doctor entry points when Node's SQLite support is disabled", () => {
    const env = { PATH: process.env.PATH, NODE_OPTIONS: "--no-experimental-sqlite" };
    const shell = spawnSync("bash", ["scripts/doctor.sh"], { env, encoding: "utf8" });
    expect(shell.status).toBe(1);
    expect(shell.stdout).toContain("SQLite: node:sqlite unavailable");
    expect(shell.stdout).not.toContain("Kit build missing");

    const cli = spawnSync(
      process.execPath,
      ["--import", join(kitRoot, "node_modules/tsx/dist/esm/index.mjs"), join(kitRoot, "src/cli.ts"), "doctor"],
      { env, encoding: "utf8" },
    );
    expect(cli.status).toBe(2);
    expect(cli.stdout).toContain("SQLite: node:sqlite unavailable");
  });

  it("does not recommend github mode when github.com auth status succeeds but /user API fails", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("PATH", fakeGh(0, 1));
    vi.stubEnv("GITHUB_TOKEN", undefined);
    vi.stubEnv("GH_TOKEN", undefined);
    expect(await runDoctor("missing")).toBe(false);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("gh CLI: installed (unauthenticated)");
    expect(output).toContain("Recommended mode: manual");
    expect(output).not.toContain("Octocode:");
  });

  it.each([0, 1])("uses gh for auth and quota when no REST token is configured (%i)", async (status) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("PATH", fakeGh(status));
    vi.stubEnv("GITHUB_TOKEN", undefined);
    vi.stubEnv("GH_TOKEN", undefined);
    const request = vi.fn();
    vi.stubGlobal("fetch", request);

    expect(await runDoctor("missing")).toBe(status === 0);
    expect(request).not.toHaveBeenCalled();
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("SQLite: node:sqlite ready");
    expect(output).toContain(status === 0
      ? "gh CLI: ready (2.99.0)"
      : "gh CLI: installed (unauthenticated)");
    expect(output).toContain("REST token: not set");
    expect(output).toContain(`Recommended mode: ${status === 0 ? "github" : "manual"}`);
    if (status === 0) {
      expect(output).toContain(`quota: code_search 2/10 (resets ${resetTime}), core 4990/5000`);
      expect(output).toContain("warning: code-search quota is low; run at most 2 live finds at once per GitHub identity or stagger starts ~60s apart.");
    } else {
      expect(output).not.toContain("quota:");
    }
    expect(output).not.toContain("Octocode:");
    expect(output).not.toContain("sentinel");
  });

  it("reports an absent gh executable without probing it", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("PATH", "");
    vi.stubEnv("GITHUB_TOKEN", undefined);
    vi.stubEnv("GH_TOKEN", undefined);
    expect(await runDoctor("missing")).toBe(false);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("gh CLI: not found");
    expect(output).not.toContain("Octocode:");
  });

  it.each([200, 401, 503])("checks GitHub with the effective credential and redacts errors (%i)", async status => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("PATH", fakeGh(1));
    vi.stubEnv("GITHUB_TOKEN", "sentinel-secret");
    const request = vi.fn(async (url: string) => url.endsWith("/rate_limit")
      ? Response.json(quota)
      : new Response('{"login":"sentinel-account"}', { status }));
    vi.stubGlobal("fetch", request);
    expect(await runDoctor("configured")).toBe(status === 200);
    expect(request).toHaveBeenCalledWith("https://api.github.com/user", expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer sentinel-secret" }),
    }));
    const output = log.mock.calls.flat().join("\n");
    expect(output).not.toContain("sentinel");
    expect(output).not.toContain("Octocode:");
    expect(output).toContain(`Recommended mode: ${status === 200 ? "github" : "manual"}`);
    if (status === 200) {
      expect(output).toContain("REST token: ready");
      expect(output).toContain("plan --request req.json --out brief.json");
      expect(output).toContain("find --brief brief.json --out docs/research/github --mode github");
    } else {
      expect(output).toContain(`REST token: rejected (${status === 401 ? "access_denied" : "incomplete_results"})`);
      expect(output).not.toContain("find --brief");
    }
  });

  it("evaluates gh CLI against the same GITHUB_TOKEN env override that gh executions inherit", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
  --version) printf '%s\n' 'gh version 2.99.0' ;;
  'auth status --hostname github.com'|'api --hostname github.com /user')
    [ -z "$GITHUB_TOKEN" ] && exit 0 || exit 1
    ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("PATH", dir);
    vi.stubEnv("GITHUB_TOKEN", "expired-env-token");
    vi.stubGlobal("fetch", async () => new Response('{"message":"Bad credentials"}', { status: 401 }));
    expect(await runDoctor("configured")).toBe(false);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("gh CLI: installed (unauthenticated)");
    expect(output).toContain("REST token: rejected (access_denied)");
    expect(output).not.toContain("Octocode:");
  });

  it.each([200, 401])("uses the gh quota when gh is ready regardless of REST readiness (%i)", async (status) => {
    const log = vi.fn();
    const runCommand = vi.fn((args: string[]) => ({
      status: 0,
      stdout: args.at(-1) === "/rate_limit" ? JSON.stringify(quota) : "gh version 2.99.0",
    }));
    const request = vi.fn(async () => Response.json({ login: "sentinel-account" }, { status }));
    expect(await inspectDoctor("configured", log, {
      runCommand,
      fetch: request,
      env: { GITHUB_TOKEN: "sentinel-secret" },
    })).toBe(true);
    expect(runCommand).toHaveBeenLastCalledWith(["api", "--hostname", "github.com", "/rate_limit"]);
    expect(request.mock.calls).toHaveLength(1);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain(status === 200 ? "REST token: ready" : "REST token: rejected (access_denied)");
    expect(output).toContain("Recommended mode: github");
    expect(output).toContain(`quota: code_search 2/10 (resets ${resetTime}), core 4990/5000`);
    expect(output).not.toContain("sentinel");
  });

  it.each([
    ["code_search", `quota: code_search 3/10 (resets ${resetTime}), core 4990/5000`],
    ["search", "quota: code_search unavailable, core 4990/5000"],
  ] as const)("reports core and code-search quota when REST returns %s", async (resource, expectedQuota) => {
    const log = vi.fn();
    const request = vi.fn(async (url: string, _init?: RequestInit) => url.endsWith("/rate_limit")
      ? Response.json({
        resources: { [resource]: { remaining: 3, limit: 10, reset }, core: quota.resources.core },
        ignored: quota.ignored,
      })
      : Response.json({ login: "sentinel-account" }));
    expect(await inspectDoctor("configured", log, {
      runCommand: () => ({ status: null, stdout: "" }),
      fetch: request,
      env: { GITHUB_TOKEN: " sentinel-secret ", GH_TOKEN: "unused-sentinel" },
    })).toBe(true);

    expect(request).toHaveBeenLastCalledWith("https://api.github.com/rate_limit", expect.objectContaining({
      method: "GET",
      headers: expect.objectContaining({ Authorization: "Bearer sentinel-secret" }),
    }));
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("REST token: ready");
    expect(output).toContain(expectedQuota);
    expect(output).not.toContain("warning:");
    expect(output).not.toContain("sentinel");
  });

  it.each([
    { status: 0, stdout: "sentinel-invalid-json" },
    { status: 0, stdout: JSON.stringify({ resources: { ...quota.resources, code_search: null } }) },
    { status: 1, stdout: "sentinel-command-failure" },
  ])("keeps the ready route when gh quota is unavailable (%#)", async (result) => {
    const log = vi.fn();
    expect(await inspectDoctor("missing", log, {
      runCommand: (args) => args.at(-1) === "/rate_limit" ? result : { status: 0, stdout: "" },
      env: {},
    })).toBe(true);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toMatch(/quota: unavailable \([^\n]+\)/);
    expect(output).toContain("Recommended mode: github");
    expect(output).not.toContain("sentinel");
  });

  it("redacts REST quota errors and keeps the ready route", async () => {
    const log = vi.fn();
    const request = vi.fn(async (url: string) => {
      if (url.endsWith("/rate_limit")) throw new Error("sentinel-request-failure");
      return Response.json({ login: "sentinel-account" });
    });
    expect(await inspectDoctor("configured", log, {
      runCommand: () => ({ status: null, stdout: "" }),
      fetch: request,
      env: { GH_TOKEN: "sentinel-secret" },
    })).toBe(true);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("REST token: ready");
    expect(output).toContain("quota: unavailable (request failed)");
    expect(output).toContain("Recommended mode: github");
    expect(output).not.toContain("sentinel");
  });

  it("skips quota when no live route is ready", async () => {
    const log = vi.fn();
    const runCommand = vi.fn(() => ({ status: null, stdout: "" }));
    const request = vi.fn();
    expect(await inspectDoctor("missing", log, { runCommand, fetch: request, env: {} })).toBe(false);
    expect(runCommand.mock.calls).toEqual([[["--version"]]]);
    expect(request).not.toHaveBeenCalled();
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("GitHub auth: missing");
    expect(output).toContain("Recommended mode: manual");
    expect(output).toContain("No live query is ready.");
    expect(output).not.toContain("quota:");
  });
});
