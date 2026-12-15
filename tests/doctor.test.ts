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

  it.each([200, 401, 503])("checks GitHub with the effective credential and redacts errors (%i)", async status => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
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
});
