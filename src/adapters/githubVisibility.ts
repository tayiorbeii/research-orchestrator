import type { RepoMetadata } from "../core/ports/EvidenceProvider.js";

export const GITHUB_PRIMARY_LIMIT_MESSAGE = /\b(?:API|primary) rate limit exceeded\b/i;

/** Call only for a live repository endpoint after handling rate limits. */
export function isRepoDenialStatus(status: number | undefined): boolean {
  return status === 403 || status === 404;
}

export function repoVisibility(repo?: { private?: boolean; visibility?: string }): RepoMetadata["visibility"] {
  if (!repo) return undefined;
  if (repo.visibility === "internal") return "internal";
  if (repo.private === true || repo.visibility === "private") return "private";
  if (repo.private === false && (repo.visibility === undefined || repo.visibility === "public")) return "public";
  return undefined;
}
