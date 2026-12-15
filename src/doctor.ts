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

export async function runDoctor(file: ReturnType<typeof loadKitEnv>): Promise<boolean> {
  const github = new GitHubEvidenceProvider();
  let auth = "missing (gh auth or GITHUB_TOKEN/GH_TOKEN required)";
  if (github.configured) {
    try {
      await github.checkAuth();
      auth = "ready";
    } catch (error) {
      auth = error instanceof ResearchError ? error.code : "unreachable or timed out";
    }
  }
  const bridge = auth === "ready" ? await checkOctocode() : "skipped (GitHub auth unavailable)";
  const mode = bridge === "ready" ? "octocode" : auth === "ready" ? "github" : "manual";
  console.log(`Node ${process.versions.node} | dist/cli.js loaded | .env: ${file}`);
  console.log(`GitHub auth: ${auth}\nOctocode: ${bridge}\nRecommended mode: ${mode}`);
  if (mode === "manual") {
    console.log("Next: verify at primary sources manually. No live query is ready. Mock output is synthetic.");
    return false;
  }
  const cli = "node '" + resolve(kitRoot, "dist/cli.js").replaceAll("'", "'\\''") + "'";
  console.log(`Next (after writing req.json): ${cli} plan --request req.json --out brief.json`);
  console.log(`Only when ready: ${cli} find --brief brief.json --out docs/research/${mode} --mode ${mode}`);
  return true;
}
