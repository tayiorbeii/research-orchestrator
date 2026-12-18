import { lstat, readFile, readdir } from "node:fs/promises";
import { join, posix } from "node:path";
import { createGitBlobSnapshot, isFullCommitSha, type VerifiedFileSnapshot } from "../../core/citations/verifyCitations.js";
import type { MaterializedRepo } from "../../core/ports/CodeIndex.js";
import { git } from "./materializer.js";

const IGNORED = new Set(["node_modules", ".git", "dist", "build", "coverage", "__pycache__"]);
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

export function isSourcePath(path: string): boolean {
  return /\.(?:[cm]?[jt]s|[jt]sx|py)$/i.test(path);
}

function isSafePath(path: string): boolean {
  return path !== "" && !path.includes("\\") && !path.includes("\0") &&
    path.split("/").every((part) => part && part !== "." && part !== ".." && !IGNORED.has(part));
}

function trackedPaths(tree: Buffer): string[] {
  return tree.toString("utf8").split("\0").flatMap((entry) => {
    if (!/^100(?:644|755) blob /.test(entry)) return [];
    const path = entry.slice(entry.indexOf("\t") + 1);
    return isSafePath(path) ? [path] : [];
  });
}

export async function listRepoPaths(repo: MaterializedRepo): Promise<string[]> {
  if (isFullCommitSha(repo.revision)) {
    await assertCommitObject(repo.localPath, repo.revision);
    return trackedPaths(await git(repo.localPath, "ls-tree", "-r", "-z", repo.revision)).sort();
  }

  const paths: string[] = [];
  async function visit(path: string): Promise<void> {
    for (const entry of await readdir(join(repo.localPath, path), { withFileTypes: true })) {
      const child = posix.join(path, entry.name);
      if (!isSafePath(child)) continue;
      if (entry.isDirectory()) await visit(child);
      if (entry.isFile()) paths.push(child);
    }
  }
  await visit("");
  return paths.sort();
}

async function assertCommitObject(localPath: string, revision: string): Promise<void> {
  const objectType = (await git(localPath, "cat-file", "-t", revision)).toString("utf8").trim();
  if (objectType !== "commit") {
    throw new Error("Commit snapshot requires a Git commit object.");
  }
}

export async function readCommitFileSnapshot(repo: MaterializedRepo, path: string): Promise<VerifiedFileSnapshot> {
  if (!isFullCommitSha(repo.revision)) {
    throw new Error("Commit snapshot requires a full 40-character commit SHA.");
  }
  await assertCommitObject(repo.localPath, repo.revision);
  if (!isSafePath(path)) throw new Error("Path must identify a file inside the repository.");
  const entries = await git(repo.localPath, "ls-tree", "-z", repo.revision, "--", `:(literal)${path}`);
  let gitBlobOid: string | undefined;
  for (const entry of entries.toString("utf8").split("\0")) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t([\s\S]+)$/i.exec(entry);
    if (match?.[1] && match[2] === path) {
      gitBlobOid = match[1];
      break;
    }
  }
  if (!gitBlobOid) throw new Error("File is missing from the commit snapshot.");
  const bytes = await git(repo.localPath, "cat-file", "blob", `${repo.revision}:${path}`);
  if (bytes.length > MAX_SOURCE_BYTES) throw new Error("Source file exceeds the code intelligence size limit.");
  const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return createGitBlobSnapshot({
    repo: repo.repo,
    sha: repo.revision,
    path,
    content,
    gitBlobOid,
  });
}

export async function readRepoFile(repo: MaterializedRepo, path: string): Promise<string> {
  if (!isSafePath(path)) throw new Error("Path must identify a file inside the repository.");
  let bytes: Buffer;
  if (isFullCommitSha(repo.revision)) {
    await assertCommitObject(repo.localPath, repo.revision);
    const entries = await git(repo.localPath, "ls-tree", "-z", repo.revision, "--", `:(literal)${path}`);
    if (!trackedPaths(entries).includes(path)) throw new Error("File is missing from the commit snapshot.");
    bytes = await git(repo.localPath, "cat-file", "blob", `${repo.revision}:${path}`);
  } else {
    let local = repo.localPath;
    for (const part of path.split("/")) {
      local = join(local, part);
      const entry = await lstat(local);
      if (entry.isSymbolicLink()) throw new Error("Repository symlinks cannot be indexed.");
      if (!entry.isDirectory() && !entry.isFile()) throw new Error("Repository path must be a regular file.");
    }
    bytes = await readFile(local);
  }
  if (bytes.length > MAX_SOURCE_BYTES) throw new Error("Source file exceeds the code intelligence size limit.");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

export async function readRepoSources(
  repo: MaterializedRepo,
  include: (path: string) => boolean = isSourcePath,
  options: { bestEffort?: boolean } = {},
): Promise<Map<string, string>> {
  const paths = (await listRepoPaths(repo)).filter(include);
  const sources = new Map<string, string>();
  for (let offset = 0; offset < paths.length; offset += 16) {
    const batch = paths.slice(offset, offset + 16);
    const contents = await Promise.all(
      batch.map((path) =>
        options.bestEffort
          ? readRepoFile(repo, path).catch(() => undefined)
          : readRepoFile(repo, path),
      ),
    );
    for (const [index, path] of batch.entries()) {
      const content = contents[index];
      if (content !== undefined) sources.set(path, content);
    }
  }
  return sources;
}
