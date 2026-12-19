import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { GitHubEvidenceProvider } from "./adapters/GitHubEvidenceProvider.js";
import { ResearchError } from "./core/errors.js";
import { kitRoot, type loadKitEnv } from "./kitEnv.js";

type CommandRunner = (args: string[]) => { status: number | null; stdout: string };

interface DoctorDependencies {
  runCommand?: CommandRunner;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

const GITHUB_HOST = "github.com";
const PROBE_TIMEOUT_MS = 5_000;
const MAX_QUOTA_JSON = 32 * 1024;

function runGh(args: string[], env: NodeJS.ProcessEnv): ReturnType<CommandRunner> {
  const captureOutput = args[0] === "--version" || args.at(-1) === "/rate_limit";
  const { status, stdout } = spawnSync("gh", args, {
    env: { ...env, GH_DEBUG: "", GH_PROMPT_DISABLED: "1" },
    encoding: "utf8",
    stdio: ["ignore", captureOutput ? "pipe" : "ignore", "ignore"],
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: MAX_QUOTA_JSON,
  });
  return { status, stdout: stdout ?? "" };
}

function checkGhCli(runCommand: CommandRunner): { status: string; authenticated: boolean } {
  const version = runCommand(["--version"]);
  if (version.status !== 0) return { status: "not found", authenticated: false };

  const cliVersion = /^gh version (\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\s|$)/.exec(version.stdout)?.[1] ?? "version unknown";
  const authenticated = runCommand(["auth", "status", "--hostname", GITHUB_HOST]).status === 0
    && runCommand(["api", "--hostname", GITHUB_HOST, "/user"]).status === 0;
  return {
    status: authenticated ? `ready (${cliVersion})` : "installed (unauthenticated)",
    authenticated,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readBucket(value: unknown) {
  const { remaining, limit, reset } = asRecord(value) ?? {};
  if (!isNonnegativeInteger(remaining) || !isNonnegativeInteger(limit) || remaining > limit) return;
  return { remaining, limit, reset };
}

function parseQuota(body: string) {
  if (body.length > MAX_QUOTA_JSON) return;
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return;
  }
  const resources = asRecord(asRecord(payload)?.resources);
  if (!resources) return;
  const core = readBucket(resources.core);
  if (!core) return;
  if (!Object.hasOwn(resources, "code_search")) return { core };
  const codeSearch = readBucket(resources.code_search);
  if (!codeSearch || !isNonnegativeInteger(codeSearch.reset)) return;
  const reset = new Date(codeSearch.reset * 1_000);
  if (!Number.isFinite(reset.getTime())) return;
  return { codeSearch, core, resetTime: reset.toTimeString().slice(0, 8) };
}

async function reportQuota(
  log: (line: string) => void,
  read: () => string | undefined | Promise<string | undefined>,
): Promise<void> {
  let body: string | undefined;
  try {
    body = await read();
  } catch {
    // Transport errors may contain credentials or raw response data.
  }
  if (body === undefined) {
    log("quota: unavailable (request failed)");
    return;
  }
  const quota = parseQuota(body);
  if (!quota) {
    log("quota: unavailable (invalid response)");
    return;
  }
  const { codeSearch, core, resetTime } = quota;
  if (!codeSearch) {
    log(`quota: code_search unavailable, core ${core.remaining}/${core.limit}`);
    return;
  }
  log(`quota: code_search ${codeSearch.remaining}/${codeSearch.limit} (resets ${resetTime}), core ${core.remaining}/${core.limit}`);
  if (codeSearch.remaining < 3) {
    log("warning: code-search quota is low; run at most 2 live finds at once per GitHub identity or stagger starts ~60s apart.");
  }
}

export async function inspectDoctor(
  file: ReturnType<typeof loadKitEnv>,
  log: (line: string) => void,
  deps: DoctorDependencies = {},
): Promise<boolean> {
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

  const env = deps.env ?? process.env;
  const runCommand = deps.runCommand ?? ((args) => runGh(args, env));
  const request = deps.fetch ?? fetch;
  const gh = checkGhCli(runCommand);
  log(`gh CLI: ${gh.status}`);
  const token = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  let rest = "not set";
  if (token) {
    const github = new GitHubEvidenceProvider({ token, fetchImpl: request });
    try {
      await github.checkAuth();
      rest = "ready";
    } catch (error) {
      const kind = error instanceof ResearchError ? error.code : "unreachable or timed out";
      rest = `rejected (${kind})`;
    }
  }
  log(`REST token: ${rest}`);
  if (gh.authenticated) {
    await reportQuota(log, () => {
      const result = runCommand(["api", "--hostname", GITHUB_HOST, "/rate_limit"]);
      return result.status === 0 ? result.stdout : undefined;
    });
  } else if (token && rest === "ready") {
    await reportQuota(log, async () => {
      const response = await request("https://api.github.com/rate_limit", {
        method: "GET",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
      return response.ok ? response.text() : undefined;
    });
  } else {
    if (!token) log("GitHub auth: missing (gh auth or GITHUB_TOKEN/GH_TOKEN required)");
    log("Recommended mode: manual");
    log("Next: verify at primary sources manually. No live query is ready. Mock output is synthetic.");
    return false;
  }
  const mode = "github";
  log(`Recommended mode: ${mode}`);
  const cli = "node '" + resolve(kitRoot, "dist/cli.js").replaceAll("'", "'\\''") + "'";
  log(`Next (after writing req.json): ${cli} plan --request req.json --out brief.json`);
  log(`Only when ready: ${cli} find --brief brief.json --out docs/research/${mode} --mode ${mode}`);
  return true;
}

export function runDoctor(file: ReturnType<typeof loadKitEnv>): Promise<boolean> {
  return inspectDoctor(file, (line) => console.log(line));
}
