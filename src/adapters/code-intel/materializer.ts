import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Effect, Layer } from "effect";
import { isFullCommitSha } from "../../core/citations/verifyCitations.js";
import {
  RepoMaterializerPort,
  type MaterializedRepo,
  type RepoMaterializer,
} from "../../core/ports/CodeIndex.js";
import type { RepoRef } from "../../core/ports/EvidenceProvider.js";

export type MaterializerRepoRef = RepoRef & { localPath?: string };
export interface MaterializerOptions {
  cacheDir?: string;
  allowLocalUnpinned?: boolean;
}
export interface PinnedRepo extends MaterializedRepo {
  cleanup(): Promise<void>;
}

export function tarballArchiveWarnings(): string[] {
  return ["Repository tarball archives omit submodule contents and hosted Git LFS objects by default."];
}

export function runCodeIntelProcess(
  command: string,
  args: string[],
  cwd: string,
  options: { env?: NodeJS.ProcessEnv; input?: Buffer } = {},
): Promise<Buffer> {
  return new Promise((accept, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: options.env,
      shell: false,
      stdio: [options.input ? "pipe" : "ignore", "pipe", "ignore"],
      timeout: 120_000,
    });
    const output: Buffer[] = [];
    let bytes = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 64 * 1024 * 1024) {
        child.kill();
        reject(new Error(`${command} exceeded the code intelligence output limit.`));
      } else output.push(chunk);
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) accept(Buffer.concat(output));
      else reject(new Error(`${command} failed (${signal ?? `exit ${code}`}).`));
    });
    if (options.input) {
      child.stdin?.on("error", reject);
      child.stdin?.end(options.input);
    }
  });
}

export function git(cwd: string, ...args: string[]): Promise<Buffer> {
  return runCodeIntelProcess("git", ["--no-replace-objects", ...args], cwd, {
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_COMMON_DIR: undefined,
      GIT_OBJECT_DIRECTORY: undefined,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
      GIT_TERMINAL_PROMPT: "0",
      GIT_LFS_SKIP_SMUDGE: "1",
    },
  });
}

async function directory(path: string): Promise<string | undefined> {
  const entry = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  return entry?.isDirectory() ? realpath(path) : undefined;
}

async function localRepo(repo: MaterializerRepoRef, localPath: string, options: MaterializerOptions): Promise<PinnedRepo> {
  const root = await git(localPath, "rev-parse", "--show-toplevel").catch(() => undefined);
  if (!root || await realpath(root.toString("utf8").trimEnd()) !== localPath) {
    if (!options.allowLocalUnpinned || isFullCommitSha(repo.ref)) {
      throw new Error("Local directory is not the root of a Git checkout.");
    }
    return { repo: repo.repo, localPath, revision: "unpinned", cleanup: async () => {} };
  }

  const revision = (await git(localPath, "rev-parse", "--verify", "HEAD")).toString("utf8").trim();
  if (!isFullCommitSha(revision)) throw new Error("Local checkout has no 40-character HEAD SHA.");
  if (isFullCommitSha(repo.ref) && repo.ref.toLowerCase() !== revision) {
    throw new Error("Local checkout HEAD does not match the requested commit SHA.");
  }
  return { repo: repo.repo, localPath, revision, cleanup: async () => {} };
}

function remoteUrl(repo: string): string {
  if (/^[\w.-]+\/[\w.-]+$/.test(repo) && !repo.split("/").some((part) => part === "." || part === "..")) {
    return `https://github.com/${repo}.git`;
  }
  const url = URL.parse(repo);
  if (url?.protocol === "file:") return url.href;
  if (url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) return url.href;
  throw new Error("Remote repository must be a GitHub owner/name, HTTPS URL, or local file URL.");
}

export async function materializePinnedRepo(repo: MaterializerRepoRef, options: MaterializerOptions = {}): Promise<PinnedRepo> {
  const localPath = repo.localPath ?? (!URL.canParse(repo.repo) ? repo.repo : undefined);
  const local = localPath && await directory(localPath);
  if (local) return localRepo(repo, local, options);
  if (repo.localPath || isAbsolute(repo.repo) || /^\.{1,2}(?:\/|$)/.test(repo.repo)) {
    throw new Error("Local repository directory does not exist.");
  }
  if (!isFullCommitSha(repo.ref)) throw new Error("Remote checkout requires a full 40-character commit SHA.");
  const sha = repo.ref.toLowerCase();
  const url = remoteUrl(repo.repo);
  const cache = resolve(options.cacheDir ?? join(tmpdir(), "research-orchestrator-checkouts"));
  await mkdir(cache, { recursive: true });
  const checkout = await mkdtemp(join(cache, "checkout-"));
  const cleanup = () => rm(checkout, { recursive: true, force: true });
  try {
    await git(checkout, "init", "--quiet", "--template=");
    await git(checkout, "remote", "add", "origin", url);
    await git(checkout, "fetch", "--depth=1", "--filter=blob:none", "--no-recurse-submodules", "origin", sha);
    await git(checkout, "-c", "core.hooksPath=/dev/null", "-c", "submodule.recurse=false", "checkout", "--detach", "FETCH_HEAD");
    const revision = (await git(checkout, "rev-parse", "--verify", "HEAD")).toString("utf8").trim();
    if (revision !== sha) throw new Error("Fetched checkout does not match the requested commit SHA.");
    return { repo: repo.repo, localPath: checkout, revision, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export const codeIntelEffect = <A>(tryRun: () => Promise<A>): Effect.Effect<A, Error> =>
  Effect.tryPromise({ try: tryRun, catch: (error) => error instanceof Error ? error : new Error(String(error)) });

export function makeRepoMaterializerLayer(options: MaterializerOptions = {}) {
  const materializer: RepoMaterializer = {
    materialize: (repo) => Effect.acquireRelease(
      codeIntelEffect(() => materializePinnedRepo(repo, options)),
      (checkout) => Effect.promise(() => checkout.cleanup()),
    ),
  };
  return Layer.succeed(RepoMaterializerPort, materializer);
}
