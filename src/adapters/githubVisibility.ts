import type { RepoMetadata } from "../core/ports/EvidenceProvider.js";

export const GITHUB_RATE_LIMIT_MESSAGE = /\brate limit\b/i;
export const GITHUB_SECONDARY_LIMIT_MESSAGE = /secondary rate limit|abuse detection|temporarily throttled|too many requests/i;

/** Call only for a live repository endpoint after handling rate limits. */
export function isRepoDenialStatus(status: number | undefined): boolean {
  return status === 404;
}

export function githubErrorMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    if (typeof parsed?.message === "string") return parsed.message;
  } catch {
    // GitHub and intermediary services can send plain text error bodies.
  }
  return body;
}

export function repoVisibility(repo?: { private?: boolean; visibility?: string }): RepoMetadata["visibility"] {
  if (!repo) return undefined;
  if (repo.visibility === "internal") return "internal";
  if (repo.private === true || repo.visibility === "private") return "private";
  if (repo.private === false && (repo.visibility === undefined || repo.visibility === "public")) return "public";
  return undefined;
}
