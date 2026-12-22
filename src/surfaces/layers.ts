import { Cause, Context, Effect, Exit, Layer, Scope } from "effect";
import { join } from "node:path";
import type { SqliteCacheStore, SqliteQuotaCoordinator } from "../adapters/sqlite-store/index.js";
import { GhGitHubEvidenceProvider } from "../adapters/github-gh/index.js";
import { createGhRunner, hasGhAuth, type GhCommandRunner } from "../adapters/github-gh/ghRunner.js";
import { GitHubEvidenceProvider, githubRestTokenFromEnv } from "../adapters/GitHubEvidenceProvider.js";
import type { GitHubEvidenceProviderConfig } from "../adapters/GitHubEvidenceProvider.js";
import { MockEvidenceProvider } from "../adapters/MockEvidenceProvider.js";
import { attachRunDeadline, registerBlockedCodeSearch, runDeadlineOf, type QuotaWaitOptions, type RunDeadline } from "../adapters/quotaWait.js";
import { FileResearchCache } from "../cache/FileResearchCache.js";
import { resolveCacheDir } from "../cache/cacheDir.js";
import { providerNotConfigured, ResearchError } from "../core/errors.js";
import { CacheStorePort, type CacheStore } from "../core/ports/CacheStore.js";
import { CodeIndexPort, RepoMaterializerPort, type CodeIndex, type RepoMaterializer } from "../core/ports/CodeIndex.js";
import { EvidenceProviderPort, type EvidenceProvider } from "../core/ports/EvidenceProvider.js";
import { QuotaCoordinatorPort, type QuotaCoordinator } from "../core/ports/QuotaCoordinator.js";
import { RepoExplainerPort, type RepoExplainer } from "../core/ports/RepoExplainer.js";
import { ResearchRuntimePort, type EvidenceOptions, type FindQuotaHooks, type ResearchRuntime } from "../core/ports/ResearchRuntime.js";
import type { loadKitEnv } from "../kitEnv.js";

export interface LiveLayerOptions {
  cacheDir?: string;
  noCache?: boolean;
  fetchImpl?: GitHubEvidenceProviderConfig["fetchImpl"];
  ghRunner?: GhCommandRunner;
  quotaTiming?: Pick<QuotaWaitOptions, "now" | "sleep">;
  deepwikiEndpoint?: string;
  envStatus?: ReturnType<typeof loadKitEnv>;
  onBudgets?: ResearchRuntime["onBudgets"];
}

const SqliteServices = Context.Service<{ cache: SqliteCacheStore; quota: SqliteQuotaCoordinator }>("research-orchestrator/SqliteServices");
const asEffect = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: (error) => error });

export function sqliteLayer(options: Pick<LiveLayerOptions, "cacheDir" | "quotaTiming"> = {}, authScope = "gh:github.com") {
  const cacheDir = resolveCacheDir(options.cacheDir);
  const adapters = Layer.effect(SqliteServices, Effect.gen(function* () {
    const [{ scopedResearchDb }, { SqliteCacheStore, SqliteQuotaCoordinator }] = yield* asEffect(() => Promise.all([
      import("../adapters/sqlite-store/db.js"), import("../adapters/sqlite-store/index.js"),
    ]));
    const handle = yield* scopedResearchDb({ dbPath: join(cacheDir, "store.sqlite") });
    const storeOptions = { authScopeHash: authScope, now: options.quotaTiming?.now };
    return {
      cache: new SqliteCacheStore(handle, storeOptions),
      quota: new SqliteQuotaCoordinator(handle, storeOptions),
    };
  }));
  return Layer.mergeAll(
    Layer.effect(CacheStorePort, Effect.map(SqliteServices, ({ cache }) => cache)),
    Layer.effect(QuotaCoordinatorPort, Effect.map(SqliteServices, ({ quota }) => quota)),
  ).pipe(Layer.provideMerge(adapters));
}

export function evidenceProviderEffect(
  input: EvidenceOptions & LiveLayerOptions = {},
  manageQuota = true,
): Effect.Effect<EvidenceProvider, unknown, Scope.Scope> {
  return Effect.gen(function* () {
    const { signal } = input;
    signal?.throwIfAborted();
    const mode = input.mode ?? "github";
    if (mode === "mock") return new MockEvidenceProvider();
    if (mode !== "github" && mode !== "gh") {
      return yield* Effect.fail(new ResearchError(
        "invalid_mode",
        `Unsupported evidence provider mode '${String(mode)}' (expected mock | github | gh).`,
        { recoverable: false, suggestedAction: "Pass mode 'github', 'gh', or 'mock'." },
      ));
    }

    const runner = input.ghRunner ?? createGhRunner();
    const hasGh = (mode === "gh" || input.ghRunner || !input.fetchImpl) && (yield* Effect.promise((effectSignal) =>
      hasGhAuth(runner, signal ? AbortSignal.any([signal, effectSignal]) : effectSignal)));
    signal?.throwIfAborted();
    if (mode === "gh" && !hasGh) {
      return yield* Effect.fail(providerNotConfigured("GitHub CLI", "Install gh and authenticate it for github.com, then retry."));
    }
    const restToken = hasGh ? undefined : githubRestTokenFromEnv();
    // gh selects environment credentials in the opposite order from the REST adapter.
    const quotaToken = hasGh ? process.env.GH_TOKEN || process.env.GITHUB_TOKEN || undefined : restToken;
    if (!hasGh && !restToken && !input.fetchImpl) {
      return yield* Effect.fail(providerNotConfigured("GitHub", "Run `gh auth login` or set GITHUB_TOKEN/GH_TOKEN, then retry."));
    }
    const { now, sleep } = input.quotaTiming ?? {};
    const deadline: RunDeadline = { now: now ?? Date.now };
    const quotaWait = { deadline, signal, sleep };
    const providerNow = now && (() => new Date(now()));
    const createProvider = (quota?: QuotaCoordinator, cache?: SqliteCacheStore) => hasGh
      ? new GhGitHubEvidenceProvider({ runner, cache, quota, quotaWait, now: providerNow, metadataTtlMs: 0 })
      : new GitHubEvidenceProvider({ token: restToken, fetchImpl: input.fetchImpl, quota, quotaWait, now: providerNow });

    // The legacy provider factory returns an unscoped provider whose caller
    // cannot release a managed quota database.
    if (!manageQuota) return createProvider();

    if (input.noCache) {
      const [{ scopedInMemoryResearchDb }, { SqliteQuotaCoordinator }] = yield* asEffect(() => Promise.all([
        import("../adapters/sqlite-store/db.js"), import("../adapters/sqlite-store/index.js"),
      ]));
      const handle = yield* Effect.mapError(
        scopedInMemoryResearchDb(),
        () => new ResearchError("incomplete_results", "The in-memory quota database could not be opened.", { recoverable: false }),
      );
      const quota = new SqliteQuotaCoordinator(handle, { authScopeHash: quotaToken ?? "gh:github.com", now });
      const provider = createProvider(quota);
      attachRunDeadline(provider, deadline);
      return provider;
    }

    const { cache, quota } = yield* Effect.mapError(
      Layer.build(sqliteLayer(input, quotaToken)).pipe(Effect.map((context) => Context.get(context, SqliteServices))),
      () => new ResearchError("incomplete_results", "The SQLite evidence cache could not be opened.", { recoverable: false }),
    );
    const provider = createProvider(quota, cache);
    const { CachedEvidenceProvider } = yield* asEffect(() => import("../adapters/sqlite-store/index.js"));
    const cached = new CachedEvidenceProvider(provider, cache, quota, { metadataTtlMs: 0, signal });
    attachRunDeadline(cached, deadline);
    return cached;
  });
}

/** A Promise entry point for callers that own a single provider lifetime. */
export async function resolveManagedEvidenceProvider(input: EvidenceOptions & LiveLayerOptions = {}) {
  const scope = Scope.makeUnsafe();
  const result = await Effect.runPromiseExit(evidenceProviderEffect(input).pipe(Scope.provide(scope)));
  if (Exit.isFailure(result)) {
    await Effect.runPromise(Scope.close(scope, result));
    throw Cause.squash(result.cause);
  }
  return {
    provider: result.value,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

/** Called on the managed provider before find wraps it for visibility tracking. */
export function findQuotaHooks(provider: EvidenceProvider): FindQuotaHooks {
  const deadline = runDeadlineOf(provider);
  if (!deadline) return {};
  const quota = (provider as EvidenceProvider & { readonly quotaCoordinator?: QuotaCoordinator }).quotaCoordinator;
  return {
    onDeadline: (deadlineAt) => { deadline.deadlineAt = deadlineAt; },
    quotaSnapshot: quota && (() => Effect.runSync(quota.snapshot("code_search"))),
    quotaNow: deadline.now,
    registerBlockedCodeSearch: (callback) => registerBlockedCodeSearch(deadline, callback),
  };
}

export function makeLiveLayer(options: LiveLayerOptions = {}) {
  const cacheDir = resolveCacheDir(options.cacheDir);
  const runtime: ResearchRuntime = {
    evidence: (input) => evidenceProviderEffect({ ...options, ...input, cacheDir, noCache: input.noCache ?? options.noCache }),
    findQuota: findQuotaHooks,
    runs: new FileResearchCache(cacheDir),
    cache: () => Layer.build(sqliteLayer({ cacheDir })).pipe(Effect.map((context) => Context.get(context, SqliteServices).cache)),
    doctor: async () => {
      const { inspectDoctor } = await import("../doctor.js");
      const lines: string[] = [];
      const ready = await inspectDoctor(options.envStatus ?? "missing", (line) => lines.push(line));
      return { ready, lines };
    },
    eval: async (outFile) => {
      const { runEval } = await import("../eval/runEval.js");
      return { ...await runEval({ outFile }) };
    },
    onBudgets: options.onBudgets,
    noCache: options.noCache,
  };
  const repositoryTools = Layer.unwrap(Effect.promise(async () => {
    const [{ DeepWikiOrientationExplainer }, { makeCodeIndexLayer, makeRepoMaterializerLayer }] = await Promise.all([
      import("../adapters/deepwiki-mcp/index.js"), import("../adapters/code-intel/index.js"),
    ]);
    const orientation = new DeepWikiOrientationExplainer({
      ...(options.deepwikiEndpoint ? { endpoint: options.deepwikiEndpoint } : {}),
      getVisibility: (repo) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const provider = yield* runtime.evidence({ mode: "github", noCache: true });
        const metadata = yield* asEffect(() => provider.getRepoMetadata(repo));
        return metadata.visibility === "public" ? "public" as const
          : metadata.visibility === "private" || metadata.visibility === "internal" ? "private" as const : "unknown" as const;
      })).pipe(Effect.orElseSucceed(() => "unknown" as const))),
    });
    return Layer.mergeAll(
      Layer.succeed(RepoExplainerPort, orientation),
      makeCodeIndexLayer(),
      makeRepoMaterializerLayer({ allowLocalUnpinned: true }),
    );
  }));
  return Layer.mergeAll(Layer.succeed(ResearchRuntimePort, runtime), repositoryTools);
}

export function makeTestLayer(services: {
  runtime: ResearchRuntime;
  evidence?: EvidenceProvider;
  cache?: CacheStore;
  explainer?: RepoExplainer;
  codeIndex?: CodeIndex;
  materializer?: RepoMaterializer;
}) {
  return Layer.mergeAll(
    Layer.succeed(ResearchRuntimePort, services.runtime),
    Layer.succeed(EvidenceProviderPort, services.evidence ?? null),
    Layer.succeed(CacheStorePort, services.cache ?? null),
    Layer.succeed(RepoExplainerPort, services.explainer ?? null),
    Layer.succeed(CodeIndexPort, services.codeIndex ?? null),
    Layer.succeed(RepoMaterializerPort, services.materializer ?? null),
  );
}
