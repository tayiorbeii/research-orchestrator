import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubEvidenceProvider } from "../src/adapters/GitHubEvidenceProvider.js";
import { MockEvidenceProvider } from "../src/adapters/MockEvidenceProvider.js";
import { FileResearchCache } from "../src/cache/FileResearchCache.js";
import {
  CachedEvidenceProvider,
  hashSearchCacheKey,
  makeSqliteCacheStoreLayer,
  makeSqliteQuotaCoordinatorLayer,
  openResearchDb,
  SqliteCacheStore,
  SqliteQuotaCoordinator,
  withImmediateTransaction,
  type ResearchDb,
} from "../src/adapters/sqlite-store/index.js";
import { ResearchError } from "../src/core/errors.js";
import { draftBriefFromGoal } from "../src/core/brief/draftBriefFromGoal.js";
import { executeBrief } from "../src/core/brief/executeBrief.js";
import { CacheStorePort } from "../src/core/ports/CacheStore.js";
import { QuotaCoordinatorPort } from "../src/core/ports/QuotaCoordinator.js";
import { findImplementations } from "../src/core/contracts/findImplementations.js";
import { markCachedVisibilityResult, readObservedRepoVisibility, trackRepoVisibility, VERIFY_REPO_VISIBILITY_LIVE } from "../src/core/ports/ResearchRuntime.js";
import type { SearchProbe } from "../src/schemas/index.js";

const repo = "example/source";
const sha = "0123456789abcdef0123456789abcdef01234567";
const alternateSha = "a".repeat(40);
const query = "unique query sentinel never persisted";
const probe: SearchProbe = { id: "probe-1", kind: "recall", query, rationale: "Test fixture", expectedSignals: [] };
const run = Effect.runSync;

let root: string;
let handle: ResearchDb;
let cache: SqliteCacheStore;
let quota: SqliteQuotaCoordinator;
let now: number;

function mockProvider() {
  return new MockEvidenceProvider({ fixture: { candidates: [], fileContents: { [repo]: {} } } });
}

function blobPath(content: string) {
  const digest = createHash("sha256").update(content).digest("hex");
  return join(handle.blobsDir, digest.slice(0, 2), digest);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "research-cache-test-"));
  handle = openResearchDb({ rootDir: root });
  now = 1_800_000_000_000;
  cache = new SqliteCacheStore(handle, { now: () => now });
  quota = new SqliteQuotaCoordinator(handle, { now: () => now });
});

afterEach(() => {
  handle.close();
  rmSync(root, { recursive: true, force: true });
});

it("preserves shared blobs and drains only the in-flight visibility checks when a find is aborted", async () => {
  const controller = new AbortController();
  const firstBatch = Promise.withResolvers<void>();
  const firstCheck = Promise.withResolvers<void>();
  const remainingChecks = Promise.withResolvers<void>();
  const repos = [repo, ...Array.from({ length: 5 }, (_, index) => `example/repo-${index}`)];
  const runs = new FileResearchCache(root);
  const input = { goal: "Find examples of a package declaration.", noCache: true };
  const inner = mockProvider();
  const baseline = await executeBrief(draftBriefFromGoal(input.goal), { provider: inner, deterministic: true });
  run(cache.putPublicBlob({ repo, sha, bytes: Buffer.from("public source") }));
  const verify = vi.fn(async (name: string) => {
    if (verify.mock.calls.length === 4) firstBatch.resolve();
    if (name === repo) await firstCheck.promise;
    else if (repos.indexOf(name) < 4) await remainingChecks.promise;
    controller.signal.throwIfAborted();
    return { repo: name, visibility: "public" as const };
  });
  const provider = new CachedEvidenceProvider(Object.assign(inner, {
    getRepoMetadata: async ({ repo: name }: { repo: string }) => ({ repo: name, owner: "example", name: name.split("/")[1]!, visibility: "public" as const }),
    [VERIFY_REPO_VISIBILITY_LIVE]: verify,
  }), cache, quota);
  const pending = findImplementations({ ...input, mode: "github" }, {
    provider, runs, signal: controller.signal,
    executeBrief: async (_brief, deps) => {
      for (const name of repos) await deps.provider.getRepoMetadata({ repo: name });
      return { ...baseline, selectedRepos: repos };
    },
  });
  const outcome = pending.catch((error: unknown) => error);
  try {
    expect(await Promise.race([firstBatch.promise.then(() => "in flight"), outcome])).toBe("in flight");
    controller.abort(new Error("find cancelled"));
    firstCheck.resolve();
    const tick = new Promise((resolve) => setImmediate(() => resolve("still draining")));
    expect(await Promise.race([outcome, tick])).toBe("still draining");
  } finally {
    firstCheck.resolve();
    remainingChecks.resolve();
    await outcome;
  }
  expect(await outcome).toBe(controller.signal.reason);
  expect(run(cache.getPublicBlob(repo, sha))).toBeDefined();
  expect(verify.mock.calls.map(([name]) => name)).toEqual(repos.slice(0, 4));
});

it.each([
  ["private metadata", false],
  ["repository 404", false],
  ["request timeout", true],
] as const)("removes final %s evidence from the find response and recomputes coverage", async (scenario, keepBlob) => {
  const path = "src/index.ts";
  const excerpt = "export function startWidget() {}";
  const brief = draftBriefFromGoal("Find startWidget.");
  brief.questions[0]!.obligations[0]!.facts = [{ kind: "quotation", path, signals: ["startWidget"], claimScope: "implemented" }];
  brief.seeds = [{ repo, origin: "user_supplied", paths: [path] }];
  brief.budgets.queryUnits = 0;
  const baseline = await executeBrief(brief, {
    provider: new MockEvidenceProvider({ fixture: { candidates: [], fileContents: { [repo]: { [path]: excerpt } } } }),
    deterministic: true,
  });
  expect(baseline.outcome, JSON.stringify(baseline.warnings)).toMatchObject({ status: "complete" });
  expect(baseline.assessments).toEqual([expect.objectContaining({ status: "supported" })]);

  const metadata = { full_name: repo, owner: { login: "example" }, name: "source" };
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ...metadata, private: false }));
  if (scenario === "private metadata") fetchImpl.mockResolvedValueOnce(Response.json({ ...metadata, visibility: "private" }));
  if (scenario === "repository 404") fetchImpl.mockResolvedValueOnce(new Response(null, { status: 404 }));
  if (scenario === "request timeout") fetchImpl.mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
  const provider = new CachedEvidenceProvider(new GitHubEvidenceProvider({ fetchImpl }), cache, quota);
  run(cache.putPublicBlob({ repo, sha, bytes: Buffer.from(excerpt) }));
  const result = await findImplementations({ brief, mode: "github" }, {
    provider, runs: new FileResearchCache(root),
    executeBrief: async (_brief, deps) => {
      expect((await deps.provider.getRepoMetadata({ repo })).visibility).toBe("public");
      return { ...baseline, providerName: "github", evidenceOrigin: "repository_observation" };
    },
  });

  expect(result.warnings).toContain("Run was not cached locally because repository visibility could not be confirmed as public.");
  expect(Boolean(run(cache.getPublicBlob(repo, sha)))).toBe(keepBlob);
  expect(result).toMatchObject({ candidates: [], selectedRepos: [], observations: [], assessments: [], evidence: [] });
  expect(result.coverage?.[0]).toMatchObject({ status: "not_attempted", supportedClaimIds: [] });
  expect(result.outcome?.status).toBe("inconclusive");
  expect(JSON.stringify(result)).not.toContain(excerpt);
});

it.each([
  ["expired deadline", undefined, {}, true, 1],
  ["rate limited", 403, { "x-ratelimit-remaining": "0" }, true, 2],
  ["rate limit in response body", 403, {}, true, 2],
  ["network failure", undefined, {}, true, 2],
  ["server error", 503, {}, true, 2],
  ["missing repository", 404, {}, false, 2],
  ["ambiguous REST 403", 403, {}, true, 2],
] as const)("withholds public run evidence and applies shared cache policy after %s", async (scenario, status, headers, keepBlob, requestCount) => {
  let clock = now;
  const deadline: { deadlineAt?: number } = {};
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
    full_name: repo, owner: { login: "example" }, name: "source", private: false,
  })).mockImplementation(async () => {
    if (status === undefined) throw new TypeError("network unavailable");
    const message = scenario === "rate limit in response body" ? "API rate limit exceeded"
      : scenario === "ambiguous REST 403" ? "Resource not accessible by personal access token" : "Request failed";
    return Response.json({ message }, { status, headers });
  });
  const provider = new CachedEvidenceProvider(new GitHubEvidenceProvider({
    fetchImpl, quota, now: () => new Date(clock), quotaWait: { deadline, now: () => clock },
  }), cache, quota);
  const runs = new FileResearchCache(root);
  const goal = "Find examples of a package declaration.";
  const baseline = await executeBrief(draftBriefFromGoal(goal), { provider: mockProvider(), deterministic: true });
  const publicBlob = Buffer.from("previously confirmed public evidence");
  run(cache.putPublicBlob({ repo, sha, bytes: publicBlob }));

  const result = await findImplementations({ goal, mode: "github" }, {
    provider, runs, onDeadline: () => { deadline.deadlineAt = clock + 1_000; },
    executeBrief: async (_brief, deps) => {
      expect((await deps.provider.getRepoMetadata({ repo })).visibility).toBe("public");
      if (scenario === "expired deadline") clock = deadline.deadlineAt!;
      return { ...baseline, evidenceOrigin: "repository_observation", selectedRepos: [repo] };
    },
  });

  expect(result.warnings).toContain("Run was not cached locally because repository visibility could not be confirmed as public.");
  expect(fetchImpl).toHaveBeenCalledTimes(requestCount);
  const cached = run(cache.getPublicBlob(repo, sha));
  expect(cached && Buffer.from(cached.bytes)).toEqual(keepBlob ? publicBlob : undefined);
});

describe("SQLite store", () => {
  it("configures WAL and rolls back partial writes", () => {
    expect(handle.dbPath).toBe(join(root, ".research-cache", "store.sqlite"));
    expect(handle.db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
    expect(handle.db.prepare("PRAGMA synchronous").get()).toMatchObject({ synchronous: 1 });
    expect(handle.db.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: 2_000 });
    expect(handle.db.prepare("PRAGMA foreign_keys").get()).toMatchObject({ foreign_keys: 1 });
    expect(() => withImmediateTransaction(handle.db, (db) => {
      db.exec("INSERT INTO schema_meta VALUES ('test', 'partial')");
      throw new Error("roll back");
    })).toThrow("roll back");
    expect(handle.db.prepare("SELECT * FROM schema_meta WHERE key = 'test'").all()).toHaveLength(0);
    const reopened = openResearchDb({ dbPath: handle.dbPath });
    expect(reopened.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()).toMatchObject({ value: "1" });
    reopened.close();
  });

  it("provides the Effect ports with managed connections", () => {
    const layers = Layer.merge(makeSqliteCacheStoreLayer({ rootDir: root }), makeSqliteQuotaCoordinatorLayer({ rootDir: root }));
    const services = run(Effect.all([CacheStorePort, QuotaCoordinatorPort]).pipe(Effect.provide(layers)));
    expect(services[0]).toBeInstanceOf(SqliteCacheStore);
    expect(services[1]).toBeInstanceOf(SqliteQuotaCoordinator);
  });

  it("keeps CAS storage independent for custom database files in the same directory", () => {
    const custom = openResearchDb({ dbPath: join(root, ".research-cache", "custom.sqlite") });
    try {
      const otherCache = new SqliteCacheStore(custom);
      const content = "independent content";
      run(otherCache.putPublicBlob({ repo, sha, bytes: Buffer.from(content) }));
      run(cache.clear());
      expect(Buffer.from(run(otherCache.getPublicBlob(repo, sha))!.bytes).toString()).toBe(content);
    } finally {
      custom.close();
    }
  });

  it("isolates validator and search records by credential scope, and deletes expired entries", () => {
    const modified = "Wed, 21 Oct 2015 07:28:00 GMT";
    const scope = "test-scope-opaque-input";
    const scoped = new SqliteCacheStore(handle, { authScopeHash: scope, now: () => now });
    run(scoped.putValidator("repo-metadata", { repo, etag: 'W/"metadata"', lastModified: modified, expiresAt: now + 60,
      value: { repo, headers: { Authorization: "Basic short", GH_TOKEN: "fixture-secret-value" },
        headerPairs: [["Authorization", "Bearer fixture-short"]] } }));
    expect(run(cache.getValidator("repo-metadata"))).toBeUndefined();
    expect(run(scoped.getValidator("repo-metadata"))).toMatchObject({ repo, etag: 'W/"metadata"', lastModified: modified,
      value: { repo, headers: { Authorization: "[REDACTED]", GH_TOKEN: "[REDACTED]" },
        headerPairs: [["Authorization", "[REDACTED]"]] } });
    const key = hashSearchCacheKey(["code_search", query]);
    run(scoped.putSearch(key, { value: { rawQuery: query, snippet: `Echo: ${query}` }, expiresAt: now + 60,
      validators: { etag: '"search"' } }, { resource: "code_search", rawQueries: [query] }));
    expect(run(cache.getSearch(key))).toBeUndefined();
    expect(run(scoped.getSearch(key))).toMatchObject({ value: { rawQuery: "[REDACTED]", snippet: "Echo: [REDACTED]" }, validators: { etag: '"search"' } });
    expect(handle.db.prepare("SELECT auth_scope_hash FROM http_validators").get()).toMatchObject({ auth_scope_hash: /^sha256:[a-f0-9]{64}$/ });
    handle.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const bytes = readFileSync(handle.dbPath);
    for (const sensitive of [scope, query, "fixture-secret-value", "Basic short", "Bearer fixture-short"]) {
      expect(bytes.includes(sensitive)).toBe(false);
    }
    now += 60;
    expect(run(scoped.getValidator("repo-metadata"))).toBeUndefined();
    expect(run(scoped.getSearch(key))).toBeUndefined();
    expect(handle.db.prepare("SELECT * FROM http_validators").all()).toHaveLength(0);
    expect(handle.db.prepare("SELECT * FROM search_cache").all()).toHaveLength(0);
  });

  it("stores redacted immutable text in the CAS and shares bytes across repos", () => {
    const content = "GITHUB_TOKEN=secret-test-value\nsource excerpt";
    const redacted = "GITHUB_TOKEN=[REDACTED]\nsource excerpt";
    const bytes = Buffer.from(content);
    run(cache.putPublicBlob({ repo, sha, bytes }));
    run(cache.putPublicBlob({ repo: "example/other", sha, bytes }));
    run(cache.putPublicBlob({ repo, sha: "main", bytes }));
    run(cache.putPublicBlob({ repo, sha: alternateSha, bytes, repoIsPrivate: true }));
    run(cache.putPublicBlob({ repo, sha: alternateSha, bytes: Uint8Array.of(0xff, 0x00) }));
    const small = new SqliteCacheStore(handle, { maxBlobBytes: 1 });
    run(small.putPublicBlob({ repo, sha: alternateSha, bytes }));
    const disabled = new SqliteCacheStore(handle, { privacyPolicy: "disabled" });
    run(disabled.putPublicBlob({ repo, sha: alternateSha, bytes }));
    expect(handle.db.prepare("SELECT redacted, byte_length FROM public_blobs").all()).toEqual([
      { redacted: 1, byte_length: Buffer.byteLength(redacted) }, { redacted: 1, byte_length: Buffer.byteLength(redacted) },
    ]);
    expect(existsSync(blobPath(content))).toBe(false);
    expect(readFileSync(blobPath(redacted), "utf8")).toBe(redacted);
    expect(Buffer.from(run(cache.getPublicBlob(repo, sha))!.bytes).toString()).toBe(redacted);
    run(cache.putValidator("a", { repo, value: {} }));
    run(cache.clear({ repo }));
    expect(run(cache.getValidator("a"))).toBeUndefined();
    expect(run(cache.getPublicBlob(repo, sha))).toBeUndefined();
    expect(existsSync(blobPath(redacted))).toBe(true);
    run(cache.clear({ repo: "example/other" }));
    expect(existsSync(blobPath(redacted))).toBe(false);
  });

  it("clears rows, truncates the WAL and removes CAS files", () => {
    const content = "public cache fixture";
    run(cache.putSearch(query, { value: [], expiresAt: now + 100 }));
    run(cache.putValidator("a", { repo, value: {} }));
    run(cache.putPublicBlob({ repo, sha, bytes: Buffer.from(content) }));
    run(quota.reserve("search", 1));
    run(cache.clear());
    expect(run(cache.getSearch(query))).toBeUndefined();
    expect(run(cache.getValidator("a"))).toBeUndefined();
    expect(run(cache.getPublicBlob(repo, sha))).toBeUndefined();
    expect(existsSync(blobPath(content))).toBe(false);
    expect(readFileSync(`${handle.dbPath}-wal`).byteLength).toBe(0);
    expect(run(quota.snapshot("search")).remaining).toBe(29);
    run(cache.clear({ includeQuota: true }));
    expect(handle.db.prepare("SELECT * FROM quota_buckets").all()).toHaveLength(0);
  });

  it("hides records written with private persistence enabled from a default cache", () => {
    const optedIn = new SqliteCacheStore(handle, { persistPrivateEvidence: true, now: () => now });
    const key = hashSearchCacheKey(query);
    run(optedIn.putValidator("private metadata", { repo, repoIsPrivate: true, value: { repo } }));
    run(optedIn.putSearch(key, { value: [{ repo }], expiresAt: now + 100 }, { repoIsPrivate: true }));
    run(optedIn.putPublicBlob({ repo, sha, repoIsPrivate: true, bytes: Buffer.from("private source") }));
    expect(run(optedIn.getValidator("private metadata"))).toBeDefined();
    expect(run(optedIn.getSearch(key))).toBeDefined();
    expect(run(optedIn.getPublicBlob(repo, sha))).toBeDefined();
    expect(run(cache.getValidator("private metadata"))).toBeUndefined();
    expect(run(cache.getSearch(key))).toBeUndefined();
    expect(run(cache.getPublicBlob(repo, sha))).toBeUndefined();
  });
});

describe("SQLite quota coordinator", () => {
  it("honors both Retry-After formats beyond the primary reset without blocking on distant resets for secondary limits", () => {
    const common = { "X-RateLimit-Limit": "5", "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": `${now / 1_000 + 2}` };
    run(quota.recordResponseHeaders("core", { ...common, "Retry-After": "15" }));
    run(quota.recordResponseHeaders("graphql", new Headers({ ...common, "Retry-After": new Date(now + 20_000).toUTCString() })));
    expect(run(quota.snapshot("core"))).toMatchObject({ remaining: 0, resetsAt: now + 15_000, cooldownUntil: now + 15_000 });
    expect(run(quota.snapshot("graphql"))).toMatchObject({ remaining: 0, resetsAt: now + 20_000, cooldownUntil: now + 20_000 });
    now += 2_000;
    expect(run(quota.reserve("core", 1))).toBeUndefined();
    expect(run(quota.tryReserveWithWait("core", 1))).toEqual({ allowed: false, waitMs: 13_000, reason: "secondary_cooldown" });
    expect(run(quota.tryReserveWithWait("graphql", 1))).toEqual({ allowed: false, waitMs: 18_000, reason: "secondary_cooldown" });
    now += 18_000;
    expect(run(quota.reserve("core", 1))).toBeDefined();
    expect(run(quota.reserve("graphql", 1))).toBeDefined();

    // Positive remaining quota + 1-hour primary reset + 2-second Retry-After must wait 2s, not 1h.
    run(quota.recordResponseHeaders("search", {
      "X-RateLimit-Limit": "30", "X-RateLimit-Remaining": "29",
      "X-RateLimit-Reset": `${now / 1_000 + 3_600}`, "Retry-After": "2",
    }));
    expect(run(quota.snapshot("search"))).toMatchObject({ remaining: 0, resetsAt: now + 2_000, cooldownUntil: now + 2_000 });
    expect(run(quota.tryReserveWithWait("search", 1))).toEqual({ allowed: false, waitMs: 2_000, reason: "secondary_cooldown" });
    // Explicit secondary classification with remaining:0 must not install a 1-hour primary block either.
    run(quota.updateFromHeaders({
      resource: "code_search", limit: 10, remaining: 0, resetsAt: now + 3_600_000, retryAfterMs: 2_000, secondary: true,
    }));
    expect(run(quota.snapshot("code_search"))).toMatchObject({ remaining: 0, resetsAt: now + 2_000, cooldownUntil: now + 2_000 });
    expect(run(quota.tryReserveWithWait("code_search", 1))).toEqual({ allowed: false, waitMs: 2_000, reason: "secondary_cooldown" });
    now += 2_000;
    expect(run(quota.reserve("search", 1))).toBeDefined();
    expect(run(quota.reserve("code_search", 1))).toBeDefined();
  });

  it("refunds unused reservations once and paces each scope independently", () => {
    const limited = run(quota.reserve("code_search", 10))!;
    expect(run(quota.tryReserveWithWait("code_search", 1))).toEqual({ allowed: false, waitMs: 60_000, reason: "sliding_window" });
    const separateScope = new SqliteQuotaCoordinator(handle, { authScopeHash: "another-scope", now: () => now });
    expect(run(separateScope.reserve("code_search", 1))).toBeDefined();
    run(limited.release());
    const replacement = run(quota.reserve("code_search", 10));
    expect(replacement).toBeDefined();
    run(limited.release());
    expect(run(quota.reserve("code_search", 1))).toBeUndefined();
    now += 60_000;
    expect(run(quota.reserve("code_search", 1))).toBeDefined();

    run(quota.updateFromHeaders({ resource: "core", limit: 3, remaining: 2, resetsAt: now + 15_000 }));
    const primary = run(quota.reserve("core", 2))!;
    expect(run(quota.snapshot("core")).remaining).toBe(0);
    expect(run(quota.tryReserveWithWait("core", 1))).toEqual({ allowed: false, waitMs: 15_000, reason: "primary_reset" });
    run(primary.release());
    expect(run(quota.snapshot("core")).remaining).toBe(2);
  });
});

describe("cached evidence provider", () => {
  it("serves confirmed-public search hits for 300s, scrubs queries, and reuses clean pinned files after restarting", async () => {
    const provider = mockProvider();
    const code = vi.spyOn(provider, "searchCode").mockResolvedValue([
      { repo, path: "src/code.ts", snippet: `Echo: ${query}`, probeId: probe.id, visibility: "public", raw: { query } },
    ]);
    const repos = vi.spyOn(provider, "searchRepos").mockResolvedValue([{ repo, visibility: "public" }]);
    const meta = vi.spyOn(provider, "getRepoMetadata").mockResolvedValue({ repo, owner: "example", name: "source", visibility: "public" });
    const file = vi.spyOn(provider, "getFile").mockImplementation(async (input) => ({
      provider: "mock", ...input, resolvedRevision: sha, readStatus: "complete",
      content: `export const from = "${input.path}:${input.startLine}";`,
    }));
    const cached = new CachedEvidenceProvider(provider, cache, quota);
    expect((await cached.getRepoMetadata({ repo })).visibility).toBe("public");
    const first = { repo, ref: sha, path: "a.ts", startLine: 2 };
    const second = { ...first, path: "b.ts" };
    const third = { ...first, startLine: 3 };
    for (const req of [first, second, third]) await cached.getFile(req);
    await cached.searchCode([probe]);
    await cached.searchRepos({ query });
    const metaCallsBeforeReopen = meta.mock.calls.length;
    expect(metaCallsBeforeReopen).toBe(4);

    const reopened = openResearchDb({ rootDir: root });
    try {
      const resumed = new CachedEvidenceProvider(provider, new SqliteCacheStore(reopened, { now: () => now }), quota);
      now += 299_999;
      for (const req of [first, second, third]) {
        expect((await resumed.getFile(req)).content).toBe(`export const from = "${req.path}:${req.startLine}";`);
      }
      expect((await resumed.searchCode([probe]))[0]).toMatchObject({ snippet: "Echo: [REDACTED]", probeId: probe.id });
      expect(await resumed.searchRepos({ query })).toEqual([{ repo, visibility: "public" }]);
      expect(file).toHaveBeenCalledTimes(3);
      expect(code).toHaveBeenCalledTimes(1);
      expect(repos).toHaveBeenCalledTimes(1);
      expect(meta).toHaveBeenCalledTimes(metaCallsBeforeReopen);
      handle.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      expect(readFileSync(handle.dbPath).includes(query)).toBe(false);
      now += 1;
      await resumed.searchCode([probe]);
      await resumed.searchRepos({ query });
      expect(code).toHaveBeenCalledTimes(2);
      expect(repos).toHaveBeenCalledTimes(2);
    } finally {
      reopened.close();
    }
  });

  it("keeps unknown visibility, secret-containing reads, missing resolvedRevision, private results, unavailable reads, and truncated trees out of default cache", async () => {
    const provider = mockProvider();
    // 1. Unknown visibility must fail closed even when no private flag is present.
    vi.spyOn(provider, "searchCode").mockResolvedValue([{ repo: "unknown/repo", path: "a.ts", probeId: probe.id, snippet: "hi" }]);
    vi.spyOn(provider, "searchRepos").mockResolvedValue([{ repo: "unknown/repo" }]);
    const metaUnknown = vi.spyOn(provider, "getRepoMetadata").mockResolvedValue({ repo: "unknown/repo", owner: "unknown", name: "repo" });
    const cachedUnknown = new CachedEvidenceProvider(provider, cache, quota);
    await cachedUnknown.searchCode([probe]);
    await cachedUnknown.searchCode([probe]);
    await cachedUnknown.searchRepos({ query });
    await cachedUnknown.getRepoMetadata({ repo: "unknown/repo" });
    await cachedUnknown.getRepoMetadata({ repo: "unknown/repo" });
    expect(metaUnknown).toHaveBeenCalledTimes(2);

    // 2. Private, unavailable, truncated, missing resolvedRevision, and redacted reads must not populate exact cache.
    const file = vi.spyOn(provider, "getFile").mockResolvedValue({ provider: "mock", repo, path: "a.ts", unavailableReason: "offline" });
    const tree = vi.spyOn(provider, "getRepoTree").mockResolvedValue({ repo, paths: ["a.ts"], truncated: true });
    const metadata = vi.spyOn(provider, "getRepoMetadata").mockImplementation(async () => ({
      repo, owner: "example", name: "source", private: true,
    }));
    const cached = new CachedEvidenceProvider(provider, cache, quota);
    for (let index = 0; index < 2; index += 1) {
      await cached.getFile({ repo, ref: sha, path: "a.ts" });
      await cached.getRepoTree!({ repo, ref: sha });
    }
    await cached.getRepoMetadata({ repo });
    file.mockResolvedValue({ provider: "mock", repo, path: "a.ts", content: "private source", resolvedRevision: sha });
    await cached.getFile({ repo, ref: sha, path: "a.ts" });
    await cached.getRepoMetadata({ repo });
    expect(tree).toHaveBeenCalledTimes(2);
    expect(metadata).toHaveBeenCalledTimes(2);

    // 3. Even on a confirmed-public repo, missing resolvedRevision or secret redaction must not serve altered bytes as exact evidence.
    const secretCached = new CachedEvidenceProvider(provider, cache, quota, { repoIsPrivate: () => false });
    file.mockReset();
    file
      .mockResolvedValueOnce({ provider: "mock", repo: "public/repo", path: "no-rev.ts", readStatus: "complete", content: "clean" })
      .mockResolvedValueOnce({ provider: "mock", repo: "public/repo", path: "no-rev.ts", readStatus: "complete", content: "clean" })
      .mockResolvedValueOnce({ provider: "mock", repo: "public/repo", path: "secret.ts", resolvedRevision: sha, readStatus: "complete", content: "GITHUB_TOKEN=secret-test-value" })
      .mockResolvedValueOnce({ provider: "mock", repo: "public/repo", path: "secret.ts", resolvedRevision: sha, readStatus: "complete", content: "GITHUB_TOKEN=secret-test-value" });
    await secretCached.getFile({ repo: "public/repo", ref: sha, path: "no-rev.ts" });
    await secretCached.getFile({ repo: "public/repo", ref: sha, path: "no-rev.ts" });
    expect((await secretCached.getFile({ repo: "public/repo", ref: sha, path: "secret.ts" })).content).toBe("GITHUB_TOKEN=secret-test-value");
    expect((await secretCached.getFile({ repo: "public/repo", ref: sha, path: "secret.ts" })).content).toBe("GITHUB_TOKEN=secret-test-value");
    expect(file).toHaveBeenCalledTimes(4);
    expect(handle.db.prepare("SELECT * FROM http_validators").all()).toHaveLength(0);
    expect(handle.db.prepare("SELECT * FROM public_blobs").all()).toHaveLength(0);
  });

  it("ignores legacy unversioned getFile cache keys so updated verification rules re-run cleanly", async () => {
    const provider = mockProvider();
    vi.spyOn(provider, "getRepoMetadata").mockResolvedValue({ repo, owner: "example", name: "source", visibility: "public" });
    const file = vi.spyOn(provider, "getFile").mockResolvedValue({
      provider: "github", repo, path: "README.md", ref: sha, resolvedRevision: sha, readStatus: "complete", content: "fresh verified body",
    });

    const cached = new CachedEvidenceProvider(provider, cache, quota);
    await cached.getRepoMetadata({ repo });
    // Seed a legacy "getFile" key matching pre-v2 cache format.
    const legacyKey = hashSearchCacheKey([provider.name, quota.authScopeHash, "getFile", { repo, ref: sha, path: "README.md" }]);
    await Effect.runPromise(cache.putFileExcerpt(legacyKey, {
      repo,
      repoIsPrivate: false,
      value: {
        file: { provider: "github", repo, path: "README.md", ref: sha, resolvedRevision: sha, readStatus: "complete" },
        visibility: "public",
      },
    }, "stale unverified symlink body"));

    const read = await cached.getFile({ repo, ref: sha, path: "README.md" });
    expect(file).toHaveBeenCalledTimes(1);
    expect(read.content).toBe("fresh verified body");
  });

  it("expires metadata and branch lookups while keeping pinned revisions and complete trees", async () => {
    const provider = mockProvider();
    const metadata = vi.spyOn(provider, "getRepoMetadata");
    const resolve = vi.spyOn(provider, "resolveRevision");
    const tree = vi.spyOn(provider, "getRepoTree");
    const cached = new CachedEvidenceProvider(provider, cache, quota, { repoIsPrivate: () => false });
    const pinned = { repo, ref: sha };
    const branch = { repo, ref: "main" };
    for (let step = 0; step < 3; step += 1) {
      await cached.getRepoMetadata({ repo });
      await cached.resolveRevision!(branch);
      await cached.resolveRevision!(pinned);
      await cached.getRepoTree!(pinned);
      now += step === 0 ? 60_000 : 240_000;
    }
    expect(metadata).toHaveBeenCalledTimes(3);
    expect(resolve.mock.calls).toEqual([[branch], [pinned], [branch]]);
    expect(tree).toHaveBeenCalledTimes(1);
  });

  it("paces cache misses outside the transaction and fails fast on longer gaps", async () => {
    const provider = mockProvider();
    const code = vi.spyOn(provider, "searchCode").mockImplementation(async () => {
      expect(handle.db.isTransaction).toBe(false);
      return [];
    });
    const wallQuota = new SqliteQuotaCoordinator(handle, { authScopeHash: "test-timer" });
    const cached = new CachedEvidenceProvider(provider, cache, wallQuota, { maxWaitMs: 50 });
    run(wallQuota.updateFromHeaders({ resource: "code_search", retryAfterMs: 20 }));
    expect(await cached.searchCode([probe])).toEqual([]);
    expect(code).toHaveBeenCalledTimes(1);
    run(wallQuota.updateFromHeaders({ resource: "code_search", retryAfterMs: 10_000 }));
    await expect(cached.searchCode([{ ...probe, query: "other fixture" }])).rejects.toMatchObject({ code: "rate_limited" });
    expect(code).toHaveBeenCalledTimes(1);
  });

  it("refunds provider configuration failures and retries a subsequent search", async () => {
    const provider = mockProvider();
    const code = vi.spyOn(provider, "searchCode").mockRejectedValueOnce(new ResearchError("provider_not_configured", "Missing credentials."));
    const cached = new CachedEvidenceProvider(provider, cache, quota);
    await expect(cached.searchCode([probe])).rejects.toMatchObject({ code: "provider_not_configured" });
    expect(run(quota.snapshot("code_search")).remaining).toBe(10);
    expect(await cached.searchCode([probe])).toEqual([]);
    expect(code).toHaveBeenCalledTimes(2);
    expect(run(quota.snapshot("code_search")).remaining).toBe(9);
  });

  it("never authorizes new writes from stale cached metadata when a repo becomes private", async () => {
    const targetRepo = "example/reclassified";
    const provider = mockProvider();
    const meta = vi.spyOn(provider, "getRepoMetadata")
      .mockResolvedValueOnce({ repo: targetRepo, owner: "example", name: "reclassified", visibility: "public" })
      .mockResolvedValueOnce({ repo: targetRepo, owner: "example", name: "reclassified", visibility: "private" });
    const file = vi.spyOn(provider, "getFile").mockResolvedValue({
      provider: "mock", repo: targetRepo, path: "secret.ts", ref: sha, resolvedRevision: sha,
      readStatus: "complete", content: "export const tokenHint = 'visible-before-recheck';",
    });

    const session1 = new CachedEvidenceProvider(provider, cache, quota);
    expect((await session1.getRepoMetadata({ repo: targetRepo })).visibility).toBe("public");

    // Second instance starts without live session confirmation: reading cached metadata must NOT mark it public for new writes.
    const session2 = new CachedEvidenceProvider(provider, cache, quota);
    expect((await session2.getRepoMetadata({ repo: targetRepo })).visibility).toBe("public");
    expect((await session2.getFile({ repo: targetRepo, path: "secret.ts", ref: sha })).content).toContain("visible-before-recheck");
    expect(meta).toHaveBeenCalledTimes(1);
    expect(file).toHaveBeenCalledTimes(1);
    expect(handle.db.prepare("SELECT * FROM public_blobs WHERE LOWER(repo) = ?").all(targetRepo)).toHaveLength(0);

    // Expire metadata TTL, fetch live private metadata, and confirm future requests still do not leak into public_blobs.
    now += 61_000;
    expect((await session2.getRepoMetadata({ repo: targetRepo })).visibility).toBe("private");
    await session2.getFile({ repo: targetRepo, path: "secret.ts", ref: sha });
    expect(meta).toHaveBeenCalledTimes(2);
    expect(file).toHaveBeenCalledTimes(2);
    expect(handle.db.prepare("SELECT * FROM public_blobs WHERE LOWER(repo) = ?").all(targetRepo)).toHaveLength(0);
  });

  it("rejects tampered CAS blob bytes and re-fetches from upstream", async () => {
    const targetRepo = "example/tampered";
    const clean = "export const intact = true;";
    const provider = mockProvider();
    const file = vi.spyOn(provider, "getFile").mockResolvedValue({
      provider: "mock", repo: targetRepo, path: "intact.ts", ref: sha, resolvedRevision: sha,
      readStatus: "complete", content: clean,
    });
    const cached = new CachedEvidenceProvider(provider, cache, quota, { repoIsPrivate: () => false });
    expect((await cached.getFile({ repo: targetRepo, path: "intact.ts", ref: sha })).content).toBe(clean);

    const row = handle.db.prepare("SELECT sha, blob_sha256 FROM public_blobs WHERE LOWER(repo) = ?").get(targetRepo) as { sha: string; blob_sha256: string };
    writeFileSync(join(handle.blobsDir, row.blob_sha256.slice(0, 2), row.blob_sha256), "export const intact = false;", "utf8");

    expect(run(cache.getPublicBlob(targetRepo, row.sha))).toBeUndefined();
    expect((await cached.getFile({ repo: targetRepo, path: "intact.ts", ref: sha })).content).toBe(clean);
    expect(file).toHaveBeenCalledTimes(2);
  });

  it("clears per-repo search cache rows case-insensitively while preserving unrelated repos", async () => {
    const provider = mockProvider();
    const search = vi.spyOn(provider, "searchCode")
      .mockResolvedValueOnce([{ repo: "Example/First", path: "a.ts", probeId: "p1", snippet: "a", visibility: "public" }])
      .mockResolvedValueOnce([{ repo: "Example/Second", path: "b.ts", probeId: "p2", snippet: "b", visibility: "public" }])
      .mockResolvedValueOnce([{ repo: "Example/First", path: "a.ts", probeId: "p1", snippet: "a2", visibility: "public" }]);

    const cached = new CachedEvidenceProvider(provider, cache, quota);
    const p1 = { ...probe, id: "p1", query: "alpha" };
    const p2 = { ...probe, id: "p2", query: "beta" };
    await cached.searchCode([p1]);
    await cached.searchCode([p2]);

    run(cache.clear({ repo: "example/first" }));
    expect((await cached.searchCode([p2]))[0]?.snippet).toBe("b");
    expect((await cached.searchCode([p1]))[0]?.snippet).toBe("a2");
    expect(search).toHaveBeenCalledTimes(3);
  });

  it("downgrades internal public visibility on metadata failure/unknown and never authorizes trackRepoVisibility from cached hits", async () => {
    const provider = mockProvider();
    const targetA = "example/became-private";
    const targetB = "example/became-unknown";
    vi.spyOn(provider, "searchCode").mockResolvedValue([
      { repo: targetA, path: "a.ts", probeId: "p1", visibility: "public" },
      { repo: targetB, path: "b.ts", probeId: "p1", visibility: "public" },
    ]);
    vi.spyOn(provider, "getRepoMetadata")
      .mockRejectedValueOnce(new ResearchError("access_denied", "not found"))
      .mockResolvedValueOnce({ repo: targetB, owner: "example", name: "became-unknown" });
    vi.spyOn(provider, "getFile").mockImplementation(async (input) => ({
      provider: "mock", ...input, resolvedRevision: sha, readStatus: "complete", content: "restricted source",
    }));

    const cached = new CachedEvidenceProvider(provider, cache, quota);
    await cached.searchCode([probe]);
    await expect(cached.getRepoMetadata({ repo: targetA })).rejects.toMatchObject({ code: "access_denied" });
    expect((await cached.getRepoMetadata({ repo: targetB })).visibility).toBeUndefined();

    // Neither targetA nor targetB may persist a subsequent getFile read into public_blobs.
    await cached.getFile({ repo: targetA, ref: sha, path: "a.ts" });
    await cached.getFile({ repo: targetB, ref: sha, path: "b.ts" });
    expect(handle.db.prepare("SELECT * FROM public_blobs WHERE LOWER(repo) IN (?, ?)").all(targetA, targetB)).toHaveLength(0);

    // Cached search or cached metadata (with metadataTtlMs > 0) must NOT mark visibility public in trackRepoVisibility.
    const cacheableProvider = mockProvider();
    vi.spyOn(cacheableProvider, "searchCode").mockResolvedValue([
      { repo: "example/cached-public", path: "c.ts", probeId: "p2", visibility: "public" },
    ]);
    vi.spyOn(cacheableProvider, "getRepoMetadata").mockResolvedValue({
      repo: "example/cached-public", owner: "example", name: "cached-public", visibility: "public",
    });
    const session1 = new CachedEvidenceProvider(cacheableProvider, cache, quota);
    const p2 = { ...probe, id: "p2", query: "cached-public-query" };
    await session1.searchCode([p2]);
    await session1.getRepoMetadata({ repo: "example/cached-public" });

    const session2 = new CachedEvidenceProvider(cacheableProvider, cache, quota);
    const tracked = trackRepoVisibility(session2);
    await tracked.provider.searchCode([p2]);
    await tracked.provider.getRepoMetadata({ repo: "example/cached-public" });
    expect(tracked.visibility.get("example/cached-public")).toBeUndefined();
  });

  it("downgrades both requested and canonical alias names when metadata recheck fails", async () => {
    const provider = mockProvider();
    vi.spyOn(provider, "getRepoMetadata")
      .mockResolvedValueOnce({ repo: "new/canonical", owner: "new", name: "canonical", visibility: "public" })
      .mockRejectedValueOnce(new ResearchError("access_denied", "gone private"));
    vi.spyOn(provider, "getFile").mockResolvedValue({
      provider: "mock", repo: "new/canonical", path: "secret.ts", ref: sha, resolvedRevision: sha,
      readStatus: "complete", content: "private content after rename",
    });

    const cached = new CachedEvidenceProvider(provider, cache, quota, { metadataTtlMs: 0 });
    const tracked = trackRepoVisibility(cached);
    await tracked.provider.getRepoMetadata({ repo: "old/alias" });
    expect(tracked.visibility.get("old/alias")).toBe("public");
    expect(tracked.visibility.get("new/canonical")).toBe("public");

    await expect(tracked.provider.getRepoMetadata({ repo: "old/alias" })).rejects.toMatchObject({ code: "access_denied" });
    expect(tracked.visibility.get("old/alias")).toBe("unknown");
    expect(tracked.visibility.get("new/canonical")).toBe("unknown");

    await tracked.provider.getFile({ repo: "new/canonical", path: "secret.ts", ref: sha });
    expect(handle.db.prepare("SELECT * FROM public_blobs WHERE LOWER(repo) IN ('old/alias', 'new/canonical')").all()).toHaveLength(0);
  });

  it("blocks memoized metadata writes, links SQLite metadata aliases, and keeps public confirmation non-transitive", async () => {
    // 1. Memoized (cached-marked) metadata from inner provider must NOT mark requested or canonical repo public.
    const inner = mockProvider();
    vi.spyOn(inner, "getRepoMetadata").mockResolvedValue(
      markCachedVisibilityResult({ repo: "memo/canonical", owner: "memo", name: "canonical", visibility: "public" }),
    );
    vi.spyOn(inner, "getFile").mockResolvedValue({
      provider: "mock", repo: "memo/canonical", path: "a.ts", ref: sha, resolvedRevision: sha,
      readStatus: "complete", content: "memoized check content",
    });
    const cachedMemo = new CachedEvidenceProvider(inner, cache, quota, { metadataTtlMs: 60_000 });
    await cachedMemo.getRepoMetadata({ repo: "memo/alias" });
    await cachedMemo.getFile({ repo: "memo/alias", path: "a.ts", ref: sha });
    await cachedMemo.getFile({ repo: "memo/canonical", path: "a.ts", ref: sha });
    expect(handle.db.prepare("SELECT * FROM public_blobs WHERE LOWER(repo) IN ('memo/alias', 'memo/canonical')").all()).toHaveLength(0);

    // 2. SQLite metadata hit registers alias so later failed recheck downgrades live-search-public canonical name.
    const recheckProvider = mockProvider();
    const metaSpy = vi.spyOn(recheckProvider, "getRepoMetadata")
      .mockResolvedValueOnce({ repo: "canon/target", owner: "canon", name: "target", visibility: "public" })
      .mockRejectedValueOnce(new ResearchError("access_denied", "recheck failed"));
    vi.spyOn(recheckProvider, "searchCode").mockResolvedValue([
      { repo: "canon/target", path: "b.ts", probeId: "p1", visibility: "public" },
    ]);
    vi.spyOn(recheckProvider, "getFile").mockResolvedValue({
      provider: "mock", repo: "canon/target", path: "b.ts", ref: sha, resolvedRevision: sha,
      readStatus: "complete", content: "post-failure content",
    });
    const seedSession = new CachedEvidenceProvider(recheckProvider, cache, quota, { metadataTtlMs: 60_000 });
    await seedSession.getRepoMetadata({ repo: "alias/source" });

    const activeSession = new CachedEvidenceProvider(recheckProvider, cache, quota, { metadataTtlMs: 60_000 });
    await activeSession.getRepoMetadata({ repo: "alias/source" });
    await activeSession.searchCode([{ ...probe, id: "p-canon", query: "canon-search" }]);
    now += 61_000;
    await expect(activeSession.getRepoMetadata({ repo: "alias/source" })).rejects.toMatchObject({ code: "access_denied" });
    expect(metaSpy).toHaveBeenCalledTimes(2);
    await activeSession.getFile({ repo: "canon/target", path: "b.ts", ref: sha });
    expect(handle.db.prepare("SELECT * FROM public_blobs WHERE LOWER(repo) = 'canon/target'").all()).toHaveLength(0);

    // 3. Historical alias link must NOT propagate new "public" back to previous canonical target.
    const redirectProvider = mockProvider();
    vi.spyOn(redirectProvider, "getRepoMetadata")
      .mockResolvedValueOnce({ repo: "old/canonical", owner: "old", name: "canonical" }) // unknown visibility
      .mockResolvedValueOnce({ repo: "other/public", owner: "other", name: "public", visibility: "public" });
    vi.spyOn(redirectProvider, "getFile").mockResolvedValue({
      provider: "mock", repo: "old/canonical", path: "c.ts", ref: sha, resolvedRevision: sha,
      readStatus: "complete", content: "old canonical stays unknown",
    });
    const redirectCached = new CachedEvidenceProvider(redirectProvider, cache, quota, { metadataTtlMs: 0 });
    const trackedRedirect = trackRepoVisibility(redirectCached);
    await trackedRedirect.provider.getRepoMetadata({ repo: "shared/alias" });
    await trackedRedirect.provider.getRepoMetadata({ repo: "shared/alias" });
    expect(trackedRedirect.visibility.get("shared/alias")).toBe("public");
    expect(trackedRedirect.visibility.get("other/public")).toBe("public");
    expect(trackedRedirect.visibility.get("old/canonical")).toBe("unknown");
    await trackedRedirect.provider.getFile({ repo: "old/canonical", path: "c.ts", ref: sha });
    expect(handle.db.prepare("SELECT * FROM public_blobs WHERE LOWER(repo) = 'old/canonical'").all()).toHaveLength(0);

    // 4. Multi-hop alias chain A -> B -> C downgrades ALL hops (including A) when C fails recheck.
    const chainProvider = mockProvider();
    vi.spyOn(chainProvider, "getRepoMetadata")
      .mockResolvedValueOnce({ repo: "chain/b", owner: "chain", name: "b", visibility: "public" })
      .mockResolvedValueOnce({ repo: "chain/c", owner: "chain", name: "c", visibility: "public" })
      .mockRejectedValueOnce(new ResearchError("access_denied", "chain c gone private"));
    vi.spyOn(chainProvider, "getFile").mockResolvedValue({
      provider: "mock", repo: "chain/a", path: "d.ts", ref: sha, resolvedRevision: sha,
      readStatus: "complete", content: "chain a must not persist after chain c fails",
    });
    const chainCached = new CachedEvidenceProvider(chainProvider, cache, quota, { metadataTtlMs: 0 });
    const trackedChain = trackRepoVisibility(chainCached);
    await trackedChain.provider.getRepoMetadata({ repo: "chain/a" }); // links a <-> b (both public)
    await trackedChain.provider.getRepoMetadata({ repo: "chain/b" }); // links b <-> c (b & c public)
    await expect(trackedChain.provider.getRepoMetadata({ repo: "chain/c" })).rejects.toMatchObject({ code: "access_denied" });
    expect(trackedChain.visibility.get("chain/a")).toBe("unknown");
    expect(trackedChain.visibility.get("chain/b")).toBe("unknown");
    expect(trackedChain.visibility.get("chain/c")).toBe("unknown");
    await trackedChain.provider.getFile({ repo: "chain/a", path: "d.ts", ref: sha });
    expect(handle.db.prepare("SELECT * FROM public_blobs WHERE LOWER(repo) = 'chain/a'").all()).toHaveLength(0);
  });

  it("blocks public persistence and evicts earlier repo cache when visibility flips private mid-session", async () => {
    const targetRepo = "example/mid-session-flip";
    const priorSha = "b".repeat(40);
    const provider = mockProvider();
    let isPrivate = false;
    vi.spyOn(provider, "getRepoMetadata").mockImplementation(async () => ({
      repo: targetRepo,
      owner: "example",
      name: "mid-session-flip",
      visibility: isPrivate ? "private" : "public",
    }));
    vi.spyOn(provider, "getFile").mockImplementation(async (input) => ({
      provider: "mock",
      ...input,
      resolvedRevision: input.ref ?? sha,
      readStatus: "complete",
      content: input.path === "public.ts" ? "export const openData = 1;" : "export const restrictedData = 2;",
    }));
    vi.spyOn(provider, "getRepoTree").mockResolvedValue({
      repo: targetRepo,
      sha,
      paths: ["restricted/file.ts"],
      entries: [{ path: "restricted/file.ts", type: "blob" }],
      truncated: false,
    });

    const cached = new CachedEvidenceProvider(provider, cache, quota, { metadataTtlMs: 60_000 });
    const tracked = trackRepoVisibility(cached);

    // Phase 1: public metadata confirms initial public read & populates cache.
    expect((await tracked.provider.getRepoMetadata({ repo: targetRepo })).visibility).toBe("public");
    expect((await tracked.provider.getFile({ repo: targetRepo, path: "public.ts", ref: priorSha })).content).toBe("export const openData = 1;");
    expect(handle.db.prepare("SELECT * FROM public_blobs WHERE LOWER(repo) = ?").all(targetRepo)).toHaveLength(1);

    // Flip repo visibility to private WITHOUT letting metadataTtlMs expire.
    isPrivate = true;
    const postFlipRead = await tracked.provider.getFile({ repo: targetRepo, path: "secret.ts", ref: sha });
    expect(postFlipRead.content).toBe("export const restrictedData = 2;");
    expect(readObservedRepoVisibility(postFlipRead)?.visibility).toBe("private");
    expect(tracked.visibility.get(targetRepo)).toBe("private");

    const postFlipTree = await tracked.provider.getRepoTree!({ repo: targetRepo, ref: sha });
    expect(postFlipTree.paths).toEqual(["restricted/file.ts"]);

    // New private file & tree must not be persisted, and prior repo cache rows are cleared.
    expect(handle.db.prepare("SELECT * FROM public_blobs WHERE LOWER(repo) = ?").all(targetRepo)).toHaveLength(0);
    expect(handle.db.prepare("SELECT * FROM http_validators WHERE LOWER(repo) = ?").all(targetRepo)).toHaveLength(0);
  });
});
