import type { RepoMetadata } from "../core/ports/EvidenceProvider.js";

export function repoVisibility(repo?: { private?: boolean; visibility?: string }): RepoMetadata["visibility"] {
  if (!repo) return undefined;
  if (repo.visibility === "internal") return "internal";
  if (repo.private === true || repo.visibility === "private") return "private";
  if (repo.private === false && (repo.visibility === undefined || repo.visibility === "public")) return "public";
  return undefined;
}
