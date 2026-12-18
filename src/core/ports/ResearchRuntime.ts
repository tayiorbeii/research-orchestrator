import { Context } from "effect";
import type { Effect, Scope } from "effect";
import type { BudgetLimits } from "../../schemas/researchBrief.js";
import type { CacheStore } from "./CacheStore.js";
import type { ResearchRun } from "../../schemas/researchRun.js";
import type { EvidenceProvider } from "./EvidenceProvider.js";

export type RepoVisibilityState = "public" | "private" | "internal" | "unknown";

export interface SaveRunOptions {
  readonly repoVisibility?: ReadonlyMap<string, RepoVisibilityState>;
  readonly persistPrivateEvidence?: boolean;
}

export interface RunStore {
  loadRun(runId: string): Promise<ResearchRun>;
  saveRun(run: ResearchRun, options?: SaveRunOptions): Promise<string>;
}

/** Internal marker tracking the original pre-migration providerName on read-only legacy runs. */
export const LEGACY_MIGRATED_PROVIDER = Symbol("research-orchestrator/legacyMigratedProvider");
/** Non-enumerable marker set on SQLite-cached responses so visibility tracking never treats stale cache hits as live public confirmation. */
export const CACHED_VISIBILITY_RESULT = Symbol("research-orchestrator/cachedVisibilityResult");
export interface LegacyProviderTagged {
  readonly [LEGACY_MIGRATED_PROVIDER]?: string;
}

function isCachedResult(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && (value as { [CACHED_VISIBILITY_RESULT]?: unknown })[CACHED_VISIBILITY_RESULT] === true);
}

export interface EvidenceOptions {
  mode?: "mock" | "github" | "gh";
  noCache?: boolean;
}

export interface ResearchRuntime {
  evidence(options: EvidenceOptions): Effect.Effect<EvidenceProvider, unknown, Scope.Scope>;
  runs: RunStore;
  cache(): Effect.Effect<CacheStore, unknown, Scope.Scope>;
  doctor(): Promise<{ ready: boolean; lines: string[] }>;
  eval(outFile?: string): Promise<Record<string, unknown>>;
  onBudgets?(budgets: BudgetLimits): void;
  readonly noCache?: boolean;
}

export function inferRepoVisibility(meta: { visibility?: string; private?: boolean }): RepoVisibilityState {
  if (meta.visibility === "public" || meta.visibility === "private" || meta.visibility === "internal") {
    return meta.visibility;
  }
  if (meta.private === true) return "private";
  if (meta.private === false) return "public";
  return "unknown";
}

export function trackRepoVisibility(provider: EvidenceProvider): {
  provider: EvidenceProvider;
  visibility: ReadonlyMap<string, RepoVisibilityState>;
} {
  const visibility = new Map<string, RepoVisibilityState>();
  const record = (repo: string | undefined, state: RepoVisibilityState | undefined, authoritative = false): void => {
    if (!repo || !state) return;
    const key = repo.toLowerCase();
    const prev = visibility.get(key);
    if (state === "private" || state === "internal") {
      visibility.set(key, state);
      return;
    }
    if (state === "unknown") {
      if (authoritative ? prev !== "private" && prev !== "internal" : !prev) {
        visibility.set(key, "unknown");
      }
      return;
    }
    if (state === "public" && prev !== "private" && prev !== "internal" && (!prev || authoritative)) {
      visibility.set(key, "public");
    }
  };
  const wrapped = new Proxy(provider, {
    get(target, prop, receiver) {
      if (prop === "searchCode") {
        return async (...args: Parameters<EvidenceProvider["searchCode"]>) => {
          const rows = await target.searchCode(...args);
          for (const row of rows) {
            if (isCachedResult(row)) {
              if (row.visibility === "private" || row.visibility === "internal") record(row.repo, row.visibility);
            } else {
              record(row.repo, row.visibility);
            }
          }
          return rows;
        };
      }
      if (prop === "searchRepos") {
        return async (...args: Parameters<EvidenceProvider["searchRepos"]>) => {
          const rows = await target.searchRepos(...args);
          for (const row of rows) {
            if (isCachedResult(row)) {
              if (row.visibility === "private" || row.visibility === "internal") record(row.repo, row.visibility);
            } else {
              record(row.repo, row.visibility);
            }
          }
          return rows;
        };
      }
      if (prop === "getRepoMetadata") {
        return async (...args: Parameters<EvidenceProvider["getRepoMetadata"]>) => {
          try {
            const meta = await target.getRepoMetadata(...args);
            const state = inferRepoVisibility(meta);
            if (isCachedResult(meta)) {
              if (state === "private" || state === "internal") {
                record(args[0]?.repo, state);
                record(meta.repo, state);
              }
            } else {
              record(args[0]?.repo, state, true);
              record(meta.repo, state, true);
            }
            return meta;
          } catch (error) {
            record(args[0]?.repo, "unknown", true);
            throw error;
          }
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { provider: wrapped, visibility };
}

export const ResearchRuntimePort = Context.Service<ResearchRuntime>("research-orchestrator/ResearchRuntime");

export class ResearchCacheReadError extends Error {
  constructor(readonly code: "not_found" | "corrupt_json" | "unknown_schema_version", message: string) {
    super(message);
    this.name = "ResearchCacheReadError";
  }
}
