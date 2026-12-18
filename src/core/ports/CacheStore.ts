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
}

export type CachePrivacyPolicy = "disabled" | "public-only";

export interface CacheClearOptions {
  readonly repo?: string;
}

export interface CacheStore {
  readonly privacyPolicy: CachePrivacyPolicy;
  getSearch(key: string): Effect.Effect<SearchCacheEntry | undefined, Error>;
  putSearch(key: string, entry: SearchCacheEntry): Effect.Effect<void, Error>;
  getPublicBlob(repo: string, sha: string): Effect.Effect<PublicBlobRecord | undefined, Error>;
  putPublicBlob(record: PublicBlobRecord): Effect.Effect<void, Error>;
  clear(options?: CacheClearOptions): Effect.Effect<void, Error>;
}

export const CacheStorePort = Context.Reference<CacheStore | null>(
  "research-orchestrator/CacheStore",
  { defaultValue: () => null },
);
