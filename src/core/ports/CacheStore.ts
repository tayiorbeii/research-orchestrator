import { Context } from "effect";
import type { Effect } from "effect";

export interface HttpValidatorRecord {
  readonly etag?: string;
  readonly lastModified?: string;
}

export interface SearchCacheEntry {
  readonly value: unknown;
  readonly expiresAt: number;
  readonly validators?: HttpValidatorRecord;
}

export interface PublicBlobRecord {
  readonly repo: string;
  readonly sha: string;
  readonly bytes: Uint8Array;
  readonly redacted?: boolean;
}

export type CachePrivacyPolicy = "disabled" | "public-only";

export interface SearchCacheGetOptions {
  readonly allowStale?: boolean;
}

export interface SearchCachePutOptions {
  readonly resource?: "core" | "search" | "code_search" | "graphql";
  readonly rawQueries?: readonly string[];
  readonly repoIsPrivate?: boolean;
}

export interface CacheClearOptions {
  readonly repo?: string;
  readonly includeQuota?: boolean;
}

export interface CacheStore {
  readonly privacyPolicy: CachePrivacyPolicy;
  getSearch(key: string, options?: SearchCacheGetOptions): Effect.Effect<SearchCacheEntry | undefined, Error>;
  putSearch(key: string, entry: SearchCacheEntry, options?: SearchCachePutOptions): Effect.Effect<void, Error>;
  getPublicBlob(repo: string, sha: string): Effect.Effect<PublicBlobRecord | undefined, Error>;
  putPublicBlob(record: PublicBlobRecord): Effect.Effect<void, Error>;
  clear(options?: CacheClearOptions): Effect.Effect<void, Error>;
}

export const CacheStorePort = Context.Reference<CacheStore | null>(
  "research-orchestrator/CacheStore",
  { defaultValue: () => null },
);
