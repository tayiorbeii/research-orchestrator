import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect, Layer } from "effect";
import {
  CacheStorePort,
  type CacheClearOptions,
  type CachePrivacyPolicy,
  type CacheStore,
  type HttpValidatorRecord,
  type PublicBlobRecord,
  type SearchCacheEntry,
  type SearchCacheGetOptions,
  type SearchCachePutOptions,
} from "../../core/ports/CacheStore.js";
import type { QuotaResource } from "../../core/ports/QuotaCoordinator.js";
import { scopedResearchDb, sqliteEffect, withImmediateTransaction, type ResearchDb, type ResearchDbOptions } from "./db.js";
import { cacheJson, hashAuthScope, hashSearchCacheKey, isHashedCacheKey, isImmutableSha, redactCacheText, searchQueryRedactor, sha256 } from "./privacy.js";

export { hashSearchCacheKey } from "./privacy.js";

export interface SqliteCacheStoreOptions extends ResearchDbOptions {
  readonly handle?: ResearchDb;
  readonly authScopeHash?: string;
  readonly privacyPolicy?: CachePrivacyPolicy;
  readonly persistPrivateEvidence?: boolean;
  readonly persistPublicShaBlobs?: boolean;
  readonly maxBlobBytes?: number;
  readonly now?: () => number;
}

export interface SqliteCacheClearOptions extends CacheClearOptions {
  readonly includeValidators?: boolean;
}

export interface SqliteSearchOptions extends SearchCachePutOptions {
  readonly resource?: QuotaResource;
  readonly rawQueries?: readonly string[];
  readonly repoIsPrivate?: boolean;
}

export interface SqliteValidatorEntry<T = unknown> extends HttpValidatorRecord {
  readonly value: T;
  readonly repo?: string;
  readonly expiresAt?: number;
}

export interface SqliteValidatorWrite<T = unknown> extends SqliteValidatorEntry<T> {
  readonly repoIsPrivate?: boolean;
}

export interface SqlitePublicBlobRecord extends PublicBlobRecord {
  readonly repoIsPrivate?: boolean;
}

interface BlobWrite {
  readonly repo: string;
  readonly sha: string;
  readonly bytes: Buffer;
  readonly redacted: boolean;
  readonly isPrivate: boolean;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const CAS_DIGEST = /^[a-f0-9]{64}$/;
const STALE_SEARCH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function safeHeader(value: string | undefined, scrubText = redactCacheText): string | null {
  return value === undefined ? null : scrubText(value);
}

function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export class SqliteCacheStore implements CacheStore {
  readonly privacyPolicy: CachePrivacyPolicy;
  readonly persistPrivateEvidence: boolean;
  readonly persistPublicShaBlobs: boolean;
  readonly maxBlobBytes: number;
  readonly now: () => number;
  private readonly scope: string;

  constructor(private readonly handle: ResearchDb, options: SqliteCacheStoreOptions = {}) {
    this.privacyPolicy = options.privacyPolicy ?? "public-only";
    this.persistPrivateEvidence = options.persistPrivateEvidence ?? false;
    this.persistPublicShaBlobs = options.persistPublicShaBlobs ?? true;
    this.maxBlobBytes = options.maxBlobBytes ?? 2 * 1024 * 1024;
    this.now = options.now ?? Date.now;
    this.scope = hashAuthScope(options.authScopeHash ?? "gh:github.com:anon");
  }

  getSearch(key: string, options: SearchCacheGetOptions = {}): Effect.Effect<SearchCacheEntry | undefined, Error> {
    return sqliteEffect(() => {
      if (this.privacyPolicy === "disabled") return;
      const cacheKey = this.searchKey(key);
      const { db } = this.handle;
      const row = db.prepare(`
        SELECT expires_at_ms, etag, last_modified, payload_json FROM search_cache WHERE cache_key = ?
      `).get(cacheKey);
      if (!row) return;
      const expiresAt = row.expires_at_ms as number;
      const now = this.now();
      if (expiresAt <= now && (!options.allowStale || expiresAt + STALE_SEARCH_RETENTION_MS <= now)) {
        db.prepare("DELETE FROM search_cache WHERE cache_key = ? AND expires_at_ms <= ?").run(cacheKey, now);
        return;
      }
      return {
        value: JSON.parse(row.payload_json as string),
        expiresAt,
        validators: row.etag || row.last_modified ? this.validators(row) : undefined,
      };
    });
  }

  putSearch(key: string, entry: SearchCacheEntry, options: SqliteSearchOptions = {}): Effect.Effect<void, Error> {
    return sqliteEffect(() => {
      if (!this.canPersist(options.repoIsPrivate)) return;
      const rawQueries = options.rawQueries ?? (isHashedCacheKey(key) ? [] : [key]);
      const redactSearch = searchQueryRedactor(rawQueries);
      this.handle.db.prepare(`
        INSERT INTO search_cache (cache_key, resource, expires_at_ms, etag, last_modified, payload_json, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (cache_key) DO UPDATE SET resource = excluded.resource, expires_at_ms = excluded.expires_at_ms,
          etag = excluded.etag, last_modified = excluded.last_modified, payload_json = excluded.payload_json,
          updated_at_ms = excluded.updated_at_ms
      `).run(this.searchKey(key), options.resource ?? "search", entry.expiresAt, safeHeader(entry.validators?.etag, redactSearch),
        safeHeader(entry.validators?.lastModified, redactSearch), cacheJson(entry.value, redactSearch, true), this.now());
    });
  }

  getValidator<T = unknown>(key: string): Effect.Effect<SqliteValidatorEntry<T> | undefined, Error> {
    return sqliteEffect(() => {
      if (this.privacyPolicy === "disabled") return;
      const cacheKey = hashSearchCacheKey([this.scope, key]);
      const { db } = this.handle;
      const row = db.prepare(`
        SELECT repo, etag, last_modified, response_json, expires_at_ms, repo_is_private FROM http_validators WHERE cache_key = ?
      `).get(cacheKey);
      if (!row) return;
      const now = this.now();
      if (row.expires_at_ms !== null && (row.expires_at_ms as number) <= now) {
        db.prepare("DELETE FROM http_validators WHERE cache_key = ? AND expires_at_ms <= ?").run(cacheKey, now);
        return;
      }
      if (!this.canPersist(row.repo_is_private === 1)) return;
      return {
        ...this.validators(row),
        value: JSON.parse(row.response_json as string) as T,
        repo: row.repo as string | null ?? undefined,
        expiresAt: row.expires_at_ms as number | null ?? undefined,
      };
    });
  }

  putValidator(key: string, entry: SqliteValidatorWrite): Effect.Effect<void, Error> {
    return sqliteEffect(() => {
      if (this.canPersist(entry.repoIsPrivate)) this.prepareValidatorWrite(key, entry)();
    });
  }

  getPublicBlob(repo: string, sha: string): Effect.Effect<PublicBlobRecord | undefined, Error> {
    return sqliteEffect(() => {
      if (this.privacyPolicy === "disabled" || !this.persistPublicShaBlobs || !isImmutableSha(sha)) return;
      const row = this.handle.db.prepare("SELECT blob_sha256, byte_length, repo_is_private, redacted FROM public_blobs WHERE repo = ? AND sha = ?")
        .get(redactCacheText(repo), sha.toLowerCase());
      if (typeof row?.blob_sha256 !== "string" || !CAS_DIGEST.test(row.blob_sha256) || !this.canPersist(row.repo_is_private === 1)) return;
      try {
        const bytes = readFileSync(this.blobPath(row.blob_sha256));
        if (typeof row.byte_length === "number" && bytes.byteLength !== row.byte_length) return;
        if (sha256(bytes) !== row.blob_sha256) return;
        return { repo, sha, bytes, redacted: row.redacted === 1 };
      } catch (error) {
        if (!missingFile(error)) throw error;
      }
    });
  }

  putPublicBlob(record: SqlitePublicBlobRecord): Effect.Effect<void, Error> {
    return sqliteEffect(() => {
      if (!isImmutableSha(record.sha)) return;
      const blob = this.prepareBlob(record.repo, record.bytes, record.repoIsPrivate);
      if (blob) this.writeBlob({ ...blob, sha: record.sha.toLowerCase() });
    });
  }

  /** The file request key identifies the revision, path and excerpt options. The blob SHA identifies its bytes. */
  putFileExcerpt(
    key: string,
    entry: SqliteValidatorWrite & { readonly repo: string },
    content: string,
  ): Effect.Effect<void, Error> {
    return sqliteEffect(() => {
      if (Buffer.byteLength(content) > this.maxBlobBytes) return;
      const blob = this.prepareBlob(entry.repo, Buffer.from(content), entry.repoIsPrivate);
      if (!blob) return;
      const sha = createHash("sha1").update(`blob ${blob.bytes.length}\0`).update(blob.bytes).digest("hex");
      const writeValidator = this.prepareValidatorWrite(key, { ...entry, value: { metadata: entry.value, sha } });
      this.writeBlob({ ...blob, sha }, writeValidator);
    });
  }

  clear(options: SqliteCacheClearOptions = {}): Effect.Effect<void, Error> {
    return sqliteEffect(() => {
      const { db } = this.handle;
      withImmediateTransaction(db, () => {
        if (options.includeQuota) db.exec("DELETE FROM quota_buckets");
        if (options.repo !== undefined) {
          const repo = redactCacheText(options.repo).toLowerCase();
          db.prepare("DELETE FROM public_blobs WHERE LOWER(repo) = ?").run(repo);
          if (options.includeValidators !== false) db.prepare("DELETE FROM http_validators WHERE LOWER(repo) = ?").run(repo);
          const deleteSearch = db.prepare("DELETE FROM search_cache WHERE cache_key = ?");
          for (const row of db.prepare("SELECT cache_key, payload_json FROM search_cache").all()) {
            if (typeof row.cache_key === "string" && payloadReferencesRepo(row.payload_json, repo)) {
              deleteSearch.run(row.cache_key);
            }
          }
          return;
        }
        db.exec("DELETE FROM search_cache; DELETE FROM public_blobs");
        if (options.includeValidators !== false) db.exec("DELETE FROM http_validators");
      });
      for (const digest of this.casDigests()) this.removeOrphan(digest);
      if (options.repo === undefined) db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    });
  }

  private searchKey(key: string): string {
    return hashSearchCacheKey([this.scope, this.persistPrivateEvidence, isHashedCacheKey(key) ? key : hashSearchCacheKey(key)]);
  }

  private canPersist(repoIsPrivate?: boolean): boolean {
    return this.privacyPolicy !== "disabled" && (!repoIsPrivate || this.persistPrivateEvidence);
  }

  private validators(row: Record<string, unknown>): HttpValidatorRecord {
    return { etag: row.etag as string | null ?? undefined, lastModified: row.last_modified as string | null ?? undefined };
  }

  private prepareValidatorWrite(key: string, entry: SqliteValidatorWrite): () => void {
    const cacheKey = hashSearchCacheKey([this.scope, key]);
    const repo = entry.repo === undefined ? null : redactCacheText(entry.repo);
    const response = cacheJson(entry.value);
    const etag = safeHeader(entry.etag);
    const lastModified = safeHeader(entry.lastModified);
    const updatedAt = this.now();
    return () => {
      this.handle.db.prepare(`
        INSERT INTO http_validators (cache_key, auth_scope_hash, repo, etag, last_modified, response_json, updated_at_ms,
          expires_at_ms, repo_is_private) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (cache_key) DO UPDATE SET repo = excluded.repo, etag = excluded.etag,
          last_modified = excluded.last_modified, response_json = excluded.response_json,
          updated_at_ms = excluded.updated_at_ms, expires_at_ms = excluded.expires_at_ms, repo_is_private = excluded.repo_is_private
      `).run(cacheKey, this.scope, repo, etag, lastModified, response, updatedAt, entry.expiresAt ?? null, Number(entry.repoIsPrivate === true));
    };
  }

  private prepareBlob(repo: string, bytes: Uint8Array, isPrivate?: boolean): Omit<BlobWrite, "sha"> | undefined {
    if (!this.canPersist(isPrivate) || !this.persistPublicShaBlobs || bytes.byteLength > this.maxBlobBytes) return;
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      return;
    }
    if (text.includes("\0")) return;
    const redacted = redactCacheText(text);
    const stored = Buffer.from(redacted);
    if (stored.byteLength > this.maxBlobBytes) return;
    return { repo: redactCacheText(repo), bytes: stored, redacted: text !== redacted, isPrivate: isPrivate === true };
  }

  private writeBlob(blob: BlobWrite, writeValidator?: () => void): void {
    const { db } = this.handle;
    const digest = sha256(blob.bytes);
    const path = this.blobPath(digest);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = join(dirname(path), `.tmp-${randomUUID()}`);
    let published = false;
    try {
      writeFileSync(temp, blob.bytes, { flag: "wx", mode: 0o600 });
      const updatedAt = this.now();
      const previous = withImmediateTransaction(db, () => {
        const row = db.prepare("SELECT blob_sha256 FROM public_blobs WHERE repo = ? AND sha = ?").get(blob.repo, blob.sha);
        // Publish under the same writer lock used to remove orphaned digests.
        renameSync(temp, path);
        published = true;
        db.prepare(`
          INSERT INTO public_blobs (repo, sha, blob_sha256, byte_length, redacted, created_at_ms, repo_is_private)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (repo, sha) DO UPDATE SET blob_sha256 = excluded.blob_sha256, byte_length = excluded.byte_length,
            redacted = excluded.redacted, created_at_ms = excluded.created_at_ms, repo_is_private = excluded.repo_is_private
        `).run(blob.repo, blob.sha, digest, blob.bytes.length, Number(blob.redacted), updatedAt, Number(blob.isPrivate));
        writeValidator?.();
        return row?.blob_sha256;
      });
      if (typeof previous === "string" && previous !== digest) this.removeOrphan(previous);
    } catch (error) {
      if (published) {
        try {
          this.removeOrphan(digest);
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "SQLite blob publication and cleanup failed.");
        }
      }
      throw error;
    } finally {
      rmSync(temp, { force: true });
    }
  }

  private blobPath(digest: string): string {
    return join(this.handle.blobsDir, digest.slice(0, 2), digest);
  }

  private *casDigests(): Iterable<string> {
    let entries;
    try {
      entries = readdirSync(this.handle.blobsDir, { withFileTypes: true });
    } catch (error) {
      if (missingFile(error)) return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9]{2}$/.test(entry.name)) continue;
      for (const digest of readdirSync(join(this.handle.blobsDir, entry.name))) {
        if (digest.startsWith(entry.name) && CAS_DIGEST.test(digest)) yield digest;
      }
    }
  }

  private removeOrphan(digest: string): void {
    if (!CAS_DIGEST.test(digest)) return;
    withImmediateTransaction(this.handle.db, (db) => {
      if (!db.prepare("SELECT 1 FROM public_blobs WHERE blob_sha256 = ? LIMIT 1").get(digest)) {
        rmSync(this.blobPath(digest), { force: true });
      }
    });
  }
}

export function makeSqliteCacheStoreLayer(options: SqliteCacheStoreOptions = {}) {
  return Layer.effect(CacheStorePort, Effect.map(scopedResearchDb(options), (handle) => new SqliteCacheStore(handle, options)));
}

function payloadReferencesRepo(rawJson: unknown, targetLower: string): boolean {
  if (typeof rawJson !== "string") return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return true;
  }
  const stack: unknown[] = [parsed];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    const record = current as Record<string, unknown>;
    if (typeof record.repo === "string" && record.repo.toLowerCase() === targetLower) return true;
    for (const value of Object.values(record)) stack.push(value);
  }
  return false;
}
