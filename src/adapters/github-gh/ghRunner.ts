import { spawn, type ChildProcess } from "node:child_process";

export interface GhRunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  discardOutput?: boolean;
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
  constructor(readonly reason: GhRunnerFailure, message: string) {
    super(message);
    this.name = "GhRunnerError";
  }
}

const DEFAULT_STDOUT_BYTES = 105 * 1024 * 1024;
const STDERR_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export function createGhRunner(config: { maxStdoutBytes?: number; timeoutMs?: number } = {}): GhCommandRunner {
  const maxStdoutBytes = config.maxStdoutBytes ?? DEFAULT_STDOUT_BYTES;
  if (!Number.isSafeInteger(maxStdoutBytes) || maxStdoutBytes < 0) {
    throw new RangeError("maxStdoutBytes must be a nonnegative integer.");
  }
  return {
    async run(args, options = {}) {
      if (args.some((arg) => /^(?:--verbose|--show-token)(?:=|$)/.test(arg) || arg === "token" || /^-[a-z]*t/i.test(arg))) {
        throw new GhRunnerError("disallowed", "Blocked a gh argument that could expose credentials.");
      }
      if (options.signal?.aborted) throw new GhRunnerError("aborted", "The gh command was aborted.");

      return new Promise<GhCommandResult>((resolve, reject) => {
        let child: ChildProcess;
        try {
          child = spawn("gh", args, {
            shell: false,
            stdio: options.discardOutput ? ["ignore", "ignore", "ignore"] : ["ignore", "pipe", "pipe"],
            env: { ...process.env, GH_DEBUG: "", GH_PROMPT_DISABLED: "1" },
          });
        } catch {
          reject(new GhRunnerError("launch", "Unable to launch or control the gh command."));
          return;
        }
        const stdout: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let stderrOverflow = false;
        let failure: GhRunnerError | undefined;

        const stop = (reason: GhRunnerFailure, message: string) => {
          if (failure) return;
          failure = new GhRunnerError(reason, message);
          child.kill("SIGKILL");
        };
        const abort = () => stop("aborted", "The gh command was aborted.");
        const timer = setTimeout(
          () => stop("timeout", "The gh command timed out."),
          options.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        );
        options.signal?.addEventListener("abort", abort, { once: true });

        child.stdout?.on("data", (chunk: Buffer) => {
          if (failure) return;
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
          failure ??= new GhRunnerError("launch", "Unable to launch or control the gh command.");
        });
        child.once("close", (exitCode) => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", abort);
          if (failure) {
            reject(failure);
            return;
          }
          const stderrDiagnostic = stderrOverflow ? "gh stderr exceeded the diagnostic limit."
            : stderrBytes > 0 ? "gh reported a diagnostic (details redacted)." : undefined;
          resolve({ stdout: Buffer.concat(stdout, stdoutBytes), exitCode, stderrDiagnostic });
        });
      });
    },
  };
}
