import { Context } from "effect";
import type { Effect, Scope } from "effect";
import type { EvidenceAnchor, LocalRepoRef, RepoRef } from "./EvidenceProvider.js";

export interface MaterializedRepo extends LocalRepoRef {
  readonly revision: string;
}

export interface AstSymbolInfo {
  readonly name: string;
  readonly kind: string;
  readonly line: number;
  readonly endLine?: number;
}

export interface AstFileIndex {
  readonly path: string;
  readonly symbols: readonly AstSymbolInfo[];
}

export interface RepoMapOptions {
  readonly focusPaths?: readonly string[];
  readonly queryTerms?: readonly string[];
  readonly maxLines?: number;
  readonly maxTokens?: number;
}

export interface RepoMapResult {
  readonly files: readonly AstFileIndex[];
  readonly truncated?: boolean;
}

export interface CallGraphEdge {
  readonly caller: { path: string; name: string };
  readonly callee: { path: string; name: string };
  readonly line?: number;
}

export interface CallGraphResult {
  readonly edges: readonly CallGraphEdge[];
  readonly truncated?: boolean;
}

export interface CitationCheckInput {
  readonly anchor: EvidenceAnchor;
}

export type CitationCheckResult =
  | { readonly verified: true }
  | { readonly verified: false; readonly reason: string };

export interface CodeIndex {
  indexFile(repo: MaterializedRepo, path: string): Effect.Effect<AstFileIndex, Error>;
  mapRepo(repo: MaterializedRepo, options?: RepoMapOptions): Effect.Effect<RepoMapResult, Error>;
  callGraph(repo: MaterializedRepo): Effect.Effect<CallGraphResult, Error>;
  checkCitation(repo: MaterializedRepo, input: CitationCheckInput): Effect.Effect<CitationCheckResult, Error>;
}

export interface RepoMaterializer {
  materialize(repo: RepoRef & { localPath?: string }): Effect.Effect<MaterializedRepo, Error, Scope.Scope>;
}

export const CodeIndexPort = Context.Reference<CodeIndex | null>(
  "research-orchestrator/CodeIndex",
  { defaultValue: () => null },
);

export const RepoMaterializerPort = Context.Reference<RepoMaterializer | null>(
  "research-orchestrator/RepoMaterializer",
  { defaultValue: () => null },
);
