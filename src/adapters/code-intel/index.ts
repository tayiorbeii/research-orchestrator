import { Layer } from "effect";
import { isFullCommitSha, verifyAnchor } from "../../core/citations/verifyCitations.js";
import {
  CodeIndexPort,
  type CitationCheckInput,
  type CitationCheckResult,
  type CodeIndex,
  type MaterializedRepo,
} from "../../core/ports/CodeIndex.js";
import { indexAstFile } from "./astIndex.js";
import { codeIntelEffect } from "./materializer.js";
import { mapRepo, type RepoMapOptions } from "./repoMap.js";
import { readRepoFile } from "./sourceFiles.js";
import { tsCallHierarchy } from "./tsCallHierarchy.js";

export class DefaultCodeIndex implements CodeIndex {
  indexFile(repo: MaterializedRepo, path: string) {
    return codeIntelEffect(() => indexAstFile(repo, path));
  }

  mapRepo(repo: MaterializedRepo, options?: RepoMapOptions) {
    return codeIntelEffect(() => mapRepo(repo, options));
  }

  callGraph(repo: MaterializedRepo) {
    return codeIntelEffect(() => tsCallHierarchy(repo));
  }

  checkCitation(repo: MaterializedRepo, { anchor }: CitationCheckInput) {
    return codeIntelEffect(async (): Promise<CitationCheckResult> => {
      if (!isFullCommitSha(repo.revision)) return { verified: false, reason: "Repository snapshot requires a full 40-character commit SHA." };
      if (!isFullCommitSha(anchor.ref)) return { verified: false, reason: "Citation requires a full 40-character commit SHA." };
      if (anchor.repo !== repo.repo) return { verified: false, reason: "Snapshot repository does not match the citation." };
      if (anchor.ref.toLowerCase() !== repo.revision.toLowerCase()) {
        return { verified: false, reason: "Snapshot SHA does not match the citation." };
      }
      const content = await readRepoFile(repo, anchor.path).catch(() => undefined);
      const snapshots = new Map(content === undefined ? [] : [[anchor.path, {
        path: anchor.path, repo: repo.repo, sha: repo.revision, content,
      }]]);
      const result = verifyAnchor(anchor, snapshots);
      return result.verified ? { verified: true } : { verified: false, reason: result.mismatchReason ?? "Citation verification failed." };
    });
  }
}

export function makeCodeIndexLayer() {
  return Layer.succeed(CodeIndexPort, new DefaultCodeIndex());
}

export { indexAstFile, indexAstSource, indexAstSources } from "./astIndex.js";
export type { AstCallSite, AstImport, AstSymbol, IndexedAstFile } from "./astIndex.js";
export { makeRepoMaterializerLayer, materializePinnedRepo, tarballArchiveWarnings } from "./materializer.js";
export type { MaterializerOptions, MaterializerRepoRef, PinnedRepo } from "./materializer.js";
export { mapRepo } from "./repoMap.js";
export type { RankedRepoMapResult, RepoMapOptions } from "./repoMap.js";
export { tsCallHierarchy } from "./tsCallHierarchy.js";
export type { CallHierarchyResult, ResolvedCallEdge } from "./tsCallHierarchy.js";
