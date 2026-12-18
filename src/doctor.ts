import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { GitHubEvidenceProvider } from "./adapters/GitHubEvidenceProvider.js";
import { ResearchError } from "./core/errors.js";
import { kitRoot, type loadKitEnv } from "./kitEnv.js";

async function checkOctocode(): Promise<string> {
  const env = process.env;
  const path = env.RESEARCH_OCTOCODE_BRIDGE;
  if (!path) return "RESEARCH_OCTOCODE_BRIDGE missing";
  const transport = env.RESEARCH_OCTOCODE_TRANSPORT || "stdio";
  if (transport === "stdio" && !env.RESEARCH_OCTOCODE_COMMAND) return "RESEARCH_OCTOCODE_COMMAND missing";
  if (transport !== "stdio" && !env.RESEARCH_OCTOCODE_URL) return "RESEARCH_OCTOCODE_URL missing";
  if (!existsSync(path)) return "bridge module missing (check RESEARCH_OCTOCODE_BRIDGE and npm run build)";
  if (resolve(path) !== resolve(kitRoot, "dist/bridges/octocode-mcp.js")) return "custom bridge not probed";
  try {
    const bridge = await import(pathToFileURL(path).href);
    return await bridge.probeOctocode() ? "ready" : "missing ghSearchCode or ghGetFileContent";
  } catch {
    return transport === "stdio"
      ? "startup failed (check executable, arguments, working directory and cached server)"
      : "connection failed (check transport, server URL and access)";
  }
}

function checkGhCli(): { status: string; authenticated: boolean } {
  const version = spawnSync("gh", ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  });
  if (version.status !== 0) return { status: "not found", authenticated: false };

  const cliVersion = /^gh version (\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\s|$)/.exec(version.stdout)?.[1] ?? "version unknown";
  const env = { ...process.env };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  const authenticated = spawnSync("gh", ["auth", "status", "--hostname", "github.com"], {
    env,
    stdio: "ignore",
    timeout: 5_000,
  }).status === 0 && spawnSync("gh", ["api", "--hostname", "github.com", "/user"], {
    env,
    stdio: "ignore",
    timeout: 5_000,
  }).status === 0;
  return {
    status: authenticated ? `ready (${cliVersion})` : "installed (unauthenticated)",
    authenticated,
  };
}

export async function inspectDoctor(file: ReturnType<typeof loadKitEnv>, log: (line: string) => void): Promise<boolean> {
  log(`Node ${process.versions.node} | dist/cli.js loaded | .env: ${file}`);
  if (Number(process.versions.node.split(".")[0]) < 24) {
    log("Node 24+ required.");
    return false;
  }
  try {
    await import("node:sqlite");
    log("SQLite: node:sqlite ready");
  } catch (error) {
    log(`SQLite: node:sqlite unavailable (${error instanceof Error ? error.message : "import failed"})`);
    return false;
  }

  const gh = checkGhCli();
  log(`gh CLI: ${gh.status}`);
  let auth = "missing (gh auth or GITHUB_TOKEN/GH_TOKEN required)";
  if (process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim()) {
    const github = new GitHubEvidenceProvider({ getGhToken: () => undefined });
    try {
      await github.checkAuth();
      auth = "ready";
    } catch (error) {
      auth = error instanceof ResearchError ? error.code : "unreachable or timed out";
    }
  } else if (gh.authenticated) {
    auth = "ready";
  }
  const bridge = auth === "ready" ? await checkOctocode() : "skipped (GitHub auth unavailable)";
  const mode = bridge === "ready" ? "octocode" : auth === "ready" ? "github" : "manual";
  log(`GitHub auth: ${auth}\nOctocode: ${bridge}\nRecommended mode: ${mode}`);
  if (mode === "manual") {
    log("Next: verify at primary sources manually. No live query is ready. Mock output is synthetic.");
    return false;
  }
  const cli = "node '" + resolve(kitRoot, "dist/cli.js").replaceAll("'", "'\\''") + "'";
  log(`Next (after writing req.json): ${cli} plan --request req.json --out brief.json`);
  log(`Only when ready: ${cli} find --brief brief.json --out docs/research/${mode} --mode ${mode}`);
  return true;
}

export function runDoctor(file: ReturnType<typeof loadKitEnv>): Promise<boolean> {
  return inspectDoctor(file, (line) => console.log(line));
}
