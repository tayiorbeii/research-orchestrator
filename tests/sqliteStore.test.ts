import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockEvidenceProvider } from "../src/adapters/MockEvidenceProvider.js";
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
import { CacheStorePort } from "../src/core/ports/CacheStore.js";
import { QuotaCoordinatorPort } from "../src/core/ports/QuotaCoordinator.js";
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
  it("honors both Retry-After formats beyond the primary reset", () => {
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
  it("serves search hits for 300 seconds and reuses separate file excerpts after restarting", async () => {
    const provider = mockProvider();
    const code = vi.spyOn(provider, "searchCode").mockResolvedValue([
      { repo, path: "src/code.ts", snippet: `Echo: ${query}`, probeId: probe.id, raw: { query } },
    ]);
    const repos = vi.spyOn(provider, "searchRepos").mockResolvedValue([{ repo }]);
    const file = vi.spyOn(provider, "getFile").mockImplementation(async (input) => ({
      provider: "mock", ...input, content: `GITHUB_TOKEN=secret-test-value\nexcerpt from ${input.path}:${input.startLine}`,
    }));
    const cached = new CachedEvidenceProvider(provider, cache, quota);
    const first = { repo, ref: sha, path: "a.ts", startLine: 2 };
    const second = { ...first, path: "b.ts" };
    const third = { ...first, startLine: 3 };
    for (const req of [first, second, third]) await cached.getFile(req);
    await cached.searchCode([probe]);
    await cached.searchRepos({ query });

    const reopened = openResearchDb({ rootDir: root });
    try {
      const resumed = new CachedEvidenceProvider(provider, new SqliteCacheStore(reopened, { now: () => now }), quota);
      now += 299_999;
      for (const req of [first, second, third]) {
        expect((await resumed.getFile(req)).content).toBe(`GITHUB_TOKEN=[REDACTED]\nexcerpt from ${req.path}:${req.startLine}`);
      }
      expect((await resumed.searchCode([probe]))[0]).toMatchObject({ snippet: "Echo: [REDACTED]", probeId: probe.id });
      expect(await resumed.searchRepos({ query })).toEqual([{ repo }]);
      expect(file).toHaveBeenCalledTimes(3);
      expect(code).toHaveBeenCalledTimes(1);
      expect(repos).toHaveBeenCalledTimes(1);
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

  it("keeps private results, unavailable reads, and truncated trees out of the default cache", async () => {
    const provider = mockProvider();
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
    file.mockResolvedValue({ provider: "mock", repo, path: "a.ts", content: "private source" });
    await cached.getFile({ repo, ref: sha, path: "a.ts" });
    await cached.getRepoMetadata({ repo });
    expect(file).toHaveBeenCalledTimes(3);
    expect(tree).toHaveBeenCalledTimes(2);
    expect(metadata).toHaveBeenCalledTimes(2);
    expect(handle.db.prepare("SELECT * FROM http_validators").all()).toHaveLength(0);
    expect(handle.db.prepare("SELECT * FROM public_blobs").all()).toHaveLength(0);
  });

  it("expires metadata and branch lookups while keeping pinned revisions and complete trees", async () => {
    const provider = mockProvider();
    const metadata = vi.spyOn(provider, "getRepoMetadata");
    const resolve = vi.spyOn(provider, "resolveRevision");
    const tree = vi.spyOn(provider, "getRepoTree");
    const cached = new CachedEvidenceProvider(provider, cache, quota);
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
});
