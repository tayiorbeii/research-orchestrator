import { spawn, type ChildProcess } from "node:child_process";

export interface GhRunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  discardOutput?: boolean;
  storedAuthOnly?: boolean;
}

export interface GhCommandResult {
  stdout: Buffer;
  exitCode: number | null;
  stderrDiagnostic?: string;
}

export interface GhCommandRunner {
  run(args: readonly string[], options?: GhRunOptions): Promise<GhCommandResult>;
}

type GhRunnerFailure = "disallowed" | "launch" | "timeout" | "aborted" | "stdout_limit";

export class GhRunnerError extends Error {
  readonly beforeSpawn: boolean;

  constructor(
    readonly reason: GhRunnerFailure,
    message: string,
    beforeSpawn = reason === "disallowed" || reason === "launch",
  ) {
    super(message);
    this.name = "GhRunnerError";
    this.beforeSpawn = beforeSpawn;
  }
}

const DEFAULT_STDOUT_BYTES = 105 * 1024 * 1024;
const STDERR_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_KILL_GRACE_MS = 200;

export function createGhRunner(config: { maxStdoutBytes?: number; timeoutMs?: number; killGraceMs?: number } = {}): GhCommandRunner {
  const maxStdoutBytes = config.maxStdoutBytes ?? DEFAULT_STDOUT_BYTES;
  const killGraceMs = config.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  if (!Number.isSafeInteger(maxStdoutBytes) || maxStdoutBytes < 0) {
    throw new RangeError("maxStdoutBytes must be a nonnegative integer.");
  }
  return {
    async run(args, options = {}) {
      if (args.some((arg) => /^(?:--verbose|--show-token)(?:=|$)/.test(arg) || arg === "token" || /^-[a-z]*t/i.test(arg))) {
        throw new GhRunnerError("disallowed", "Blocked a gh argument that could expose credentials.", true);
      }
      if (options.signal?.aborted) throw new GhRunnerError("aborted", "The gh command was aborted.", true);

      return new Promise<GhCommandResult>((resolve, reject) => {
        let child: ChildProcess;
        try {
          const env: NodeJS.ProcessEnv = { ...process.env, GH_DEBUG: "", GH_PROMPT_DISABLED: "1" };
          if (options.storedAuthOnly) {
            delete env.GH_TOKEN;
            delete env.GITHUB_TOKEN;
          }
          child = spawn("gh", args, {
            shell: false,
            stdio: options.discardOutput ? ["ignore", "ignore", "ignore"] : ["ignore", "pipe", "pipe"],
            env,
          });
        } catch {
          reject(new GhRunnerError("launch", "Unable to launch or control the gh command.", true));
          return;
        }
        const stdout: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let stderrOverflow = false;
        let failure: GhRunnerError | undefined;
        let settled = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const cleanupTimers = () => {
          clearTimeout(timer);
          if (killTimer !== undefined) clearTimeout(killTimer);
          options.signal?.removeEventListener("abort", abort);
        };
        const destroyStreams = () => {
          child.stdout?.destroy();
          child.stderr?.destroy();
        };
        const settleReject = (err: GhRunnerError) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          destroyStreams();
          reject(err);
        };
        const stop = (reason: GhRunnerFailure, message: string) => {
          if (failure || settled) return;
          failure = new GhRunnerError(reason, message, false);
          clearTimeout(timer);
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore if already exited.
          }
          killTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore if already exited.
            }
            settleReject(failure!);
          }, killGraceMs);
        };
        const abort = () => stop("aborted", "The gh command was aborted.");
        const timer = setTimeout(
          () => stop("timeout", "The gh command timed out."),
          options.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        );
        options.signal?.addEventListener("abort", abort, { once: true });

        child.stdout?.on("data", (chunk: Buffer) => {
          if (failure || settled) return;
          if (stdoutBytes + chunk.length > maxStdoutBytes) {
            stop("stdout_limit", "The gh response exceeded the stdout byte limit.");
            return;
          }
          stdout.push(chunk);
          stdoutBytes += chunk.length;
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          // gh can echo queries and account details here. Retain only bounded diagnostics.
          stderrOverflow ||= stderrBytes + chunk.length > STDERR_BYTES;
          stderrBytes = Math.min(stderrBytes + chunk.length, STDERR_BYTES);
        });
        child.once("error", () => {
          failure ??= new GhRunnerError("launch", "Unable to launch or control the gh command.", child.pid === undefined);
          settleReject(failure);
        });
        child.once("exit", () => {
          if (failure) settleReject(failure);
        });
        child.once("close", (exitCode) => {
          if (failure) {
            settleReject(failure);
            return;
          }
          if (settled) return;
          settled = true;
          cleanupTimers();
          const stderrDiagnostic = stderrOverflow ? "gh stderr exceeded the diagnostic limit."
            : stderrBytes > 0 ? "gh reported a diagnostic (details redacted)." : undefined;
          resolve({ stdout: Buffer.concat(stdout, stdoutBytes), exitCode, stderrDiagnostic });
        });
      });
    },
  };
}

export async function hasGhAuth(runner: GhCommandRunner, storedAuthOnly = false): Promise<boolean> {
  try {
    const result = await runner.run(["auth", "status", "--hostname", "github.com"], {
      discardOutput: true, storedAuthOnly, timeoutMs: 5_000,
    });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}
