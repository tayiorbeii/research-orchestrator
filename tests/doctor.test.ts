import { mkdtempSync, mkdirSync, copyFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadKitEnv, kitRoot } from "../src/kitEnv.js";
import { runDoctor } from "../src/doctor.js";
import { probeOctocode } from "../bridges/octocode-mcp.js";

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
    expect(env.RESEARCH_OCTOCODE_BRIDGE).toBe(join(dir, "dist/bridges/octocode-mcp.js"));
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
    vi.stubEnv("RESEARCH_OCTOCODE_BRIDGE", undefined);
    expect(await runDoctor("missing")).toBe(false);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("gh CLI: installed (unauthenticated)");
    expect(output).toContain("Recommended mode: manual");
  });

  it.each([0, 1])("uses only the gh auth exit status when no token is configured (%i)", async (status) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("PATH", fakeGh(status));
    vi.stubEnv("GITHUB_TOKEN", undefined);
    vi.stubEnv("GH_TOKEN", undefined);
    vi.stubEnv("RESEARCH_OCTOCODE_BRIDGE", undefined);
    const request = vi.fn();
    vi.stubGlobal("fetch", request);

    expect(await runDoctor("missing")).toBe(status === 0);
    expect(request).not.toHaveBeenCalled();
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("SQLite: node:sqlite ready");
    expect(output).toContain(status === 0
      ? "gh CLI: ready (2.99.0)"
      : "gh CLI: installed (unauthenticated)");
    expect(output).toContain(`Recommended mode: ${status === 0 ? "github" : "manual"}`);
    expect(output).not.toContain("sentinel");
  });

  it("reports an absent gh executable without probing it", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("PATH", "");
    vi.stubEnv("GITHUB_TOKEN", undefined);
    vi.stubEnv("GH_TOKEN", undefined);
    expect(await runDoctor("missing")).toBe(false);
    expect(log.mock.calls.flat().join("\n")).toContain("gh CLI: not found");
  });

  it.each([200, 401, 503])("checks GitHub with the effective credential and redacts errors (%i)", async status => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("PATH", fakeGh(0));
    vi.stubEnv("GITHUB_TOKEN", "sentinel-secret");
    vi.stubEnv("RESEARCH_OCTOCODE_BRIDGE", "/missing/sentinel-path");
    vi.stubEnv("RESEARCH_OCTOCODE_TRANSPORT", "stdio");
    vi.stubEnv("RESEARCH_OCTOCODE_COMMAND", "npx");
    const request = vi.fn(async () => new Response('{"login":"sentinel-account"}', { status }));
    vi.stubGlobal("fetch", request);
    expect(await runDoctor("configured")).toBe(status === 200);
    expect(request).toHaveBeenCalledWith("https://api.github.com/user", expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer sentinel-secret" }),
    }));
    const output = log.mock.calls.flat().join("\n");
    expect(output).not.toContain("sentinel");
    expect(output).toContain(`Recommended mode: ${status === 200 ? "github" : "manual"}`);
    if (status === 200) {
      expect(output).toContain("bridge module missing");
      expect(output).toContain("plan --request req.json --out brief.json");
      expect(output).toContain("find --brief brief.json --out docs/research/github --mode github");
    } else expect(output).not.toContain("find --brief");
  });

  it("names a missing command before attempting any MCP connection", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("PATH", "");
    vi.stubEnv("GITHUB_TOKEN", "fake");
    vi.stubGlobal("fetch", async () => new Response("{}"));
    vi.stubEnv("RESEARCH_OCTOCODE_BRIDGE", join(kitRoot, "dist/bridges/octocode-mcp.js"));
    vi.stubEnv("RESEARCH_OCTOCODE_TRANSPORT", "stdio");
    vi.stubEnv("RESEARCH_OCTOCODE_COMMAND", "");
    await runDoctor("missing");
    expect(log.mock.calls.flat().join("\n")).toContain("RESEARCH_OCTOCODE_COMMAND missing");
  });

  it.each([true, false])("checks tools/list without a search (all tools present: %s)", async complete => {
    const server = `
      const input = require("node:readline").createInterface({ input: process.stdin });
      input.on("line", line => {
        const { method, id, params } = JSON.parse(line);
        if (id === undefined) return;
        if (!["initialize", "tools/list"].includes(method)) process.exit(1);
        const names = ${JSON.stringify(complete ? ["ghSearchCode", "ghGetFileContent"] : ["ghSearchCode"])};
        const result = method === "initialize"
          ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
          : { tools: names.map(name => ({ name, inputSchema: { type: "object" } })) };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });`;
    expect(await probeOctocode({
      RESEARCH_OCTOCODE_COMMAND: process.execPath,
      RESEARCH_OCTOCODE_ARGS: JSON.stringify(["-e", server]),
      GH_TOKEN: "fake",
    })).toBe(complete);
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
    expect(output).toContain("GitHub auth: access_denied");
  });
});
