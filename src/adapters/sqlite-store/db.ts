import { mkdirSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";

export interface ResearchDbOptions {
  /** Base for relative database paths. Application callers pass an absolute dbPath. */
  readonly rootDir?: string;
  /** Absolute path or a path relative to rootDir. */
  readonly dbPath?: string;
}

export interface ResearchDb {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly blobsDir: string;
  close(): void;
}

const SCHEMA_VERSION = "1";
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS http_validators (
    cache_key TEXT PRIMARY KEY, auth_scope_hash TEXT NOT NULL, repo TEXT,
    etag TEXT, last_modified TEXT, response_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL, expires_at_ms INTEGER, repo_is_private INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS http_validators_repo ON http_validators (repo);
  CREATE TABLE IF NOT EXISTS search_cache (
    cache_key TEXT PRIMARY KEY, resource TEXT NOT NULL, expires_at_ms INTEGER NOT NULL,
    etag TEXT, last_modified TEXT, payload_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS public_blobs (
    repo TEXT NOT NULL, sha TEXT NOT NULL, blob_sha256 TEXT NOT NULL, byte_length INTEGER NOT NULL,
    redacted INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, repo_is_private INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (repo, sha)
  );
  CREATE INDEX IF NOT EXISTS public_blobs_digest ON public_blobs (blob_sha256);
  CREATE TABLE IF NOT EXISTS quota_buckets (
    auth_scope_hash TEXT NOT NULL, resource TEXT NOT NULL, limit_count INTEGER, remaining INTEGER,
    reset_at_ms INTEGER, cooldown_until_ms INTEGER, window_timestamps_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL, PRIMARY KEY (auth_scope_hash, resource)
  );
`;

const retrySignal = new Int32Array(new SharedArrayBuffer(4));

function isLockContention(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, errcode } = error as { code?: string; errcode?: number };
  // node:sqlite exposes SQLite's extended result code in errcode.
  const primaryCode = (errcode ?? 0) & 0xff;
  return primaryCode === 5 || primaryCode === 6 || code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
}

function retryLock<T>(run: () => T): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return run();
    } catch (error) {
      if (attempt === 2 || !isLockContention(error)) throw error;
      Atomics.wait(retrySignal, 0, 0, (5 + Math.random() * 5) * 2 ** attempt);
    }
  }
}

/** The callback runs once, synchronously. Lock retries happen before it starts. */
export function withImmediateTransaction<T>(db: DatabaseSync, fn: (db: DatabaseSync) => T): T {
  retryLock(() => db.exec("BEGIN IMMEDIATE"));
  try {
    const value = fn(db);
    if (value && typeof (value as { then?: unknown }).then === "function") {
      throw new TypeError("SQLite transaction callbacks must be synchronous.");
    }
    db.exec("COMMIT");
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function openResearchDb(options: ResearchDbOptions = {}): ResearchDb {
  const dbPath = resolve(options.rootDir ?? process.cwd(), options.dbPath ?? ".research-cache/store.sqlite");
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = initializeResearchDb(dbPath, true);
  return {
    db,
    dbPath,
    blobsDir: resolve(dirname(dbPath), basename(dbPath) === "store.sqlite" ? "blobs" : `${basename(dbPath)}.blobs`),
    close: () => { if (db.isOpen) db.close(); },
  };
}

function openInMemoryResearchDb(): ResearchDb {
  const dbPath = ":memory:";
  const db = initializeResearchDb(dbPath, false);
  return {
    db,
    dbPath,
    get blobsDir(): never { throw new Error("The in-memory research database has no blob directory."); },
    close: () => { if (db.isOpen) db.close(); },
  };
}

function initializeResearchDb(dbPath: string, onDisk: boolean): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    if (onDisk) {
      db.exec("PRAGMA busy_timeout = 2000");
      retryLock(() => db.exec("PRAGMA journal_mode = WAL"));
      db.exec("PRAGMA synchronous = NORMAL");
    }
    db.exec("PRAGMA foreign_keys = ON");
    withImmediateTransaction(db, () => {
      db.exec("CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      const schema = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
      if (schema?.value === SCHEMA_VERSION) return;
      if (schema) throw new Error("Unsupported research cache schema version.");
      db.exec(SCHEMA);
      db.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
    });
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

export function sqliteEffect<T>(run: () => T): Effect.Effect<T, Error> {
  return Effect.try({ try: run, catch: (error) => error instanceof Error ? error : new Error(String(error)) });
}

export function scopedResearchDb(options: ResearchDbOptions & { readonly handle?: ResearchDb }) {
  if (options.handle) return Effect.succeed(options.handle);
  return acquireResearchDb(() => openResearchDb(options));
}

export function scopedInMemoryResearchDb() {
  return acquireResearchDb(openInMemoryResearchDb);
}

function acquireResearchDb(open: () => ResearchDb) {
  return Effect.acquireRelease(sqliteEffect(open), (handle) => Effect.sync(() => handle.close()));
}
