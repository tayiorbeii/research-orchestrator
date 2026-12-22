import { Context } from "effect";
import type { Effect, Scope } from "effect";
import type { BudgetLimits } from "../../schemas/researchBrief.js";
import type { CacheStore } from "./CacheStore.js";
import type { ResearchRun } from "../../schemas/researchRun.js";
import type { EvidenceProvider } from "./EvidenceProvider.js";
import type { QuotaSnapshot } from "./QuotaCoordinator.js";
import { ResearchError } from "../errors.js";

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
/** Non-enumerable marker carrying live visibility observed during a fallback probe (for example, a 404 metadata check). */
export const OBSERVED_REPO_VISIBILITY = Symbol("research-orchestrator/observedRepoVisibility");
/** Internal live visibility check symbol bypassing TTL and validator caches before persisting or emitting source evidence. */
export const VERIFY_REPO_VISIBILITY_LIVE = Symbol("research-orchestrator/verifyRepoVisibilityLive");
export interface ObservedRepoVisibility {
  readonly repo: string;
  readonly canonicalRepo?: string;
  readonly visibility: RepoVisibilityState;
  /** A live repository endpoint returned a definitive denial. */
  readonly inaccessible?: true;
}
export interface LiveVisibilityVerifiableProvider {
  [VERIFY_REPO_VISIBILITY_LIVE]?(repo: string, signal?: AbortSignal): Promise<ObservedRepoVisibility>;
}
export interface LegacyProviderTagged {
  readonly [LEGACY_MIGRATED_PROVIDER]?: string;
}

export function markObservedRepoVisibility<T extends object>(value: T, info: ObservedRepoVisibility): T {
  Object.defineProperty(value, OBSERVED_REPO_VISIBILITY, {
    value: info,
    enumerable: false,
    configurable: true,
  });
  return value;
}

export function readObservedRepoVisibility(value: unknown): ObservedRepoVisibility | undefined {
  if (!value || typeof value !== "object") return undefined;
  const info = (value as { [OBSERVED_REPO_VISIBILITY]?: unknown })[OBSERVED_REPO_VISIBILITY];
  if (!info || typeof info !== "object") return undefined;
  const { repo, canonicalRepo, visibility, inaccessible } = info as Partial<ObservedRepoVisibility>;
  if (typeof repo !== "string") return undefined;
  if (visibility !== "public" && visibility !== "private" && visibility !== "internal" && visibility !== "unknown") {
    return undefined;
  }
  return {
    repo, canonicalRepo: typeof canonicalRepo === "string" ? canonicalRepo : undefined, visibility,
    ...(visibility === "unknown" && inaccessible === true ? { inaccessible } : {}),
  };
}

export function markCachedVisibilityResult<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  const clone = Array.isArray(value) ? [...value] : { ...value };
  Object.defineProperty(clone, CACHED_VISIBILITY_RESULT, {
    value: true,
    enumerable: false,
    configurable: true,
  });
  return clone as T;
}

export function isCachedVisibilityResult(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && (value as { [CACHED_VISIBILITY_RESULT]?: unknown })[CACHED_VISIBILITY_RESULT] === true);
}

export function collectRepoAliases(
  aliases: ReadonlyMap<string, ReadonlySet<string>>,
  start: string,
): string[] {
  const root = start.toLowerCase();
  const visited = new Set<string>([root]);
  const queue = [root];
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index]!;
    for (const next of aliases.get(current) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return [...visited];
}

export interface EvidenceOptions {
  mode?: "mock" | "github" | "gh";
  noCache?: boolean;
  signal?: AbortSignal;
}

export interface FindQuotaHooks {
  onDeadline?: (deadlineAt: number) => void;
  quotaSnapshot?: () => QuotaSnapshot | undefined;
  quotaNow?: () => number;
  registerBlockedCodeSearch?: (callback: () => Promise<void>) => () => void;
}

/** A quota reservation refused before a provider request was sent. */
export class LocalQuotaRefusal extends ResearchError {
  readonly resetsAt?: number;
  readonly retryAfterMs?: number;

  constructor(message: string, options: {
    resetsAt?: number;
    retryAfterMs?: number;
    recoverable?: boolean;
    suggestedAction?: string;
  } = {}) {
    super("rate_limited", message, options);
    this.name = "LocalQuotaRefusal";
    this.resetsAt = boundedQuotaTime(options.resetsAt);
    this.retryAfterMs = boundedQuotaTime(options.retryAfterMs);
  }

  override toJSON() {
    return {
      ...super.toJSON(),
      ...(this.resetsAt !== undefined ? { resetsAt: this.resetsAt } : {}),
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
    };
  }
}

function boundedQuotaTime(value: number | undefined): number | undefined {
  return value !== undefined && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

export interface ResearchRuntime {
  evidence(options: EvidenceOptions): Effect.Effect<EvidenceProvider, unknown, Scope.Scope>;
  findQuota?(provider: EvidenceProvider): FindQuotaHooks;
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
  if (meta.visibility == null && meta.private === false) return "public";
  return "unknown";
}

export async function verifyLiveRepoVisibility(
  provider: EvidenceProvider,
  repo: string,
  signal?: AbortSignal,
): Promise<ObservedRepoVisibility> {
  try {
    return await readLiveRepoVisibility(provider, repo, signal);
  } catch (error) {
    rethrowVisibilityAbort(error, signal);
    return readObservedRepoVisibility(error) ?? { repo, visibility: "unknown" };
  }
}

export async function readLiveRepoVisibility(
  provider: EvidenceProvider,
  repo: string,
  signal?: AbortSignal,
): Promise<ObservedRepoVisibility> {
  signal?.throwIfAborted();
  const verifiable = provider as EvidenceProvider & LiveVisibilityVerifiableProvider;
  if (typeof verifiable[VERIFY_REPO_VISIBILITY_LIVE] === "function") {
    const observed = await verifiable[VERIFY_REPO_VISIBILITY_LIVE](repo, signal);
    signal?.throwIfAborted();
    return observed;
  }
  const meta = await provider.getRepoMetadata({ repo });
  signal?.throwIfAborted();
  return {
    repo,
    ...(meta.repo ? { canonicalRepo: meta.repo } : {}),
    visibility: isCachedVisibilityResult(meta) ? "unknown" : inferRepoVisibility(meta),
  };
}

export function rethrowVisibilityAbort(error: unknown, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (error instanceof Error && error.name === "AbortError") throw error;
}

export function trackRepoVisibility(provider: EvidenceProvider): {
  provider: EvidenceProvider;
  visibility: ReadonlyMap<string, RepoVisibilityState>;
} {
  const visibility = new Map<string, RepoVisibilityState>();
  const aliases = new Map<string, Set<string>>();
  const linkAlias = (a: string | undefined, b: string | undefined): void => {
    if (!a || !b) return;
    const left = a.toLowerCase();
    const right = b.toLowerCase();
    if (left === right) return;
    let leftSet = aliases.get(left);
    if (!leftSet) aliases.set(left, leftSet = new Set());
    leftSet.add(right);
    let rightSet = aliases.get(right);
    if (!rightSet) aliases.set(right, rightSet = new Set());
    rightSet.add(left);
  };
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
  const recordWithAliases = (repo: string | undefined, state: RepoVisibilityState | undefined, authoritative = false): void => {
    if (!repo || !state) return;
    if (state === "public") {
      record(repo, state, authoritative);
      return;
    }
    for (const name of collectRepoAliases(aliases, repo)) {
      record(name, state, authoritative);
    }
  };
  const wrapped = new Proxy(provider, {
    get(target, prop, receiver) {
      if (prop === "searchCode") {
        return async (...args: Parameters<EvidenceProvider["searchCode"]>) => {
          const rows = await target.searchCode(...args);
          for (const row of rows) {
            if (isCachedVisibilityResult(row)) {
              if (row.visibility === "private" || row.visibility === "internal") recordWithAliases(row.repo, row.visibility);
            } else {
              recordWithAliases(row.repo, row.visibility);
            }
          }
          return rows;
        };
      }
      if (prop === "searchRepos") {
        return async (...args: Parameters<EvidenceProvider["searchRepos"]>) => {
          const rows = await target.searchRepos(...args);
          for (const row of rows) {
            if (isCachedVisibilityResult(row)) {
              if (row.visibility === "private" || row.visibility === "internal") recordWithAliases(row.repo, row.visibility);
            } else {
              recordWithAliases(row.repo, row.visibility);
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
            linkAlias(args[0]?.repo, meta.repo);
            if (isCachedVisibilityResult(meta)) {
              if (state === "private" || state === "internal") {
                recordWithAliases(args[0]?.repo, state);
                recordWithAliases(meta.repo, state);
              }
            } else {
              recordWithAliases(args[0]?.repo, state, true);
              recordWithAliases(meta.repo, state, true);
            }
            return meta;
          } catch (error) {
            rethrowVisibilityAbort(error);
            recordWithAliases(args[0]?.repo, "unknown", true);
            throw error;
          }
        };
      }
      if (prop === VERIFY_REPO_VISIBILITY_LIVE) {
        return async (repo: string, signal?: AbortSignal): Promise<ObservedRepoVisibility> => {
          const observed = await verifyLiveRepoVisibility(target, repo, signal);
          linkAlias(repo, observed.canonicalRepo);
          recordWithAliases(repo, observed.visibility, true);
          if (observed.canonicalRepo) recordWithAliases(observed.canonicalRepo, observed.visibility, true);
          return observed;
        };
      }
      if (prop === "getRepoTree" || prop === "resolveRevision") {
        const method = prop === "getRepoTree" ? target.getRepoTree : target.resolveRevision;
        if (typeof method !== "function") return undefined;
        return async (...args: [import("./EvidenceProvider.js").RepoRef]) => {
          try {
            const out = await (method as (input: import("./EvidenceProvider.js").RepoRef) => Promise<unknown>).apply(target, args);
            const observed = readObservedRepoVisibility(out);
            if (observed) {
              linkAlias(args[0]?.repo, observed.canonicalRepo);
              recordWithAliases(args[0]?.repo, observed.visibility, true);
              if (observed.canonicalRepo) recordWithAliases(observed.canonicalRepo, observed.visibility, true);
            }
            return out;
          } catch (error) {
            const observed = readObservedRepoVisibility(error);
            if (observed) {
              linkAlias(args[0]?.repo, observed.canonicalRepo);
              recordWithAliases(args[0]?.repo, observed.visibility, true);
              if (observed.canonicalRepo) recordWithAliases(observed.canonicalRepo, observed.visibility, true);
            }
            throw error;
          }
        };
      }
      if (prop === "getFile") {
        return async (...args: Parameters<EvidenceProvider["getFile"]>) => {
          try {
            const file = await target.getFile(...args);
            const observed = readObservedRepoVisibility(file);
            if (observed) {
              linkAlias(args[0]?.repo, observed.canonicalRepo);
              recordWithAliases(args[0]?.repo, observed.visibility, true);
              if (observed.canonicalRepo) recordWithAliases(observed.canonicalRepo, observed.visibility, true);
            }
            return file;
          } catch (error) {
            const observed = readObservedRepoVisibility(error);
            if (observed) {
              linkAlias(args[0]?.repo, observed.canonicalRepo);
              recordWithAliases(args[0]?.repo, observed.visibility, true);
              if (observed.canonicalRepo) recordWithAliases(observed.canonicalRepo, observed.visibility, true);
            } else if (error instanceof ResearchError && error.code === "access_denied") {
              recordWithAliases(args[0]?.repo, "unknown", true);
            }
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
