import { randomUUID } from "node:crypto";
import { Effect, Layer } from "effect";
import {
  QuotaCoordinatorPort,
  type QuotaCoordinator,
  type QuotaReservation,
  type QuotaResource,
  type QuotaSnapshot,
  type RateLimitHeaderUpdate,
} from "../../core/ports/QuotaCoordinator.js";
import { scopedResearchDb, sqliteEffect, withImmediateTransaction, type ResearchDb, type ResearchDbOptions } from "./db.js";
import { hashAuthScope } from "./privacy.js";

interface QuotaWindow {
  readonly limit: number;
  readonly windowMs: number;
}

export interface SqliteQuotaCoordinatorOptions extends ResearchDbOptions {
  readonly handle?: ResearchDb;
  /** Host and credential scope identifier. The store hashes it before writing. */
  readonly authScopeHash?: string;
  readonly now?: () => number;
  readonly windows?: Partial<Record<QuotaResource, QuotaWindow>>;
}

export interface SqliteQuotaSnapshot extends QuotaSnapshot {
  readonly cooldownUntil?: number;
}

type WaitReason = "secondary_cooldown" | "primary_reset" | "sliding_window" | "units_exceed_window";

export type QuotaReservationAttempt =
  | { readonly allowed: true; readonly reservation: QuotaReservation; readonly waitMs: 0; readonly reason?: undefined }
  | { readonly allowed: false; readonly reservation?: undefined; readonly waitMs: number; readonly reason: WaitReason };

interface WindowReservation {
  readonly id: string;
  readonly at: number;
  readonly units: number;
}

interface Bucket {
  limit?: number;
  remaining?: number;
  resetsAt?: number;
  cooldownUntil?: number;
  window: WindowReservation[];
}

export class SqliteQuotaCoordinator implements QuotaCoordinator {
  readonly authScopeHash: string;
  private readonly now: () => number;
  private readonly windows: Partial<Record<QuotaResource, QuotaWindow>>;

  constructor(private readonly handle: ResearchDb, options: SqliteQuotaCoordinatorOptions = {}) {
    this.authScopeHash = hashAuthScope(options.authScopeHash ?? "gh:github.com:anon");
    this.now = options.now ?? Date.now;
    this.windows = {
      code_search: { limit: 10, windowMs: 60_000 },
      search: { limit: 30, windowMs: 60_000 },
      ...options.windows,
    };
  }

  reserve(resource: QuotaResource, units: number): Effect.Effect<QuotaReservation | undefined, Error> {
    return Effect.map(this.tryReserveWithWait(resource, units), (attempt) => attempt.reservation);
  }

  tryReserveWithWait(resource: QuotaResource, units = 1): Effect.Effect<QuotaReservationAttempt, Error> {
    return sqliteEffect(() => {
      if (!Number.isSafeInteger(units) || units <= 0) throw new RangeError("Quota units must be a positive integer.");
      const window = this.windows[resource];
      if (window && units > window.limit) {
        return { allowed: false, waitMs: Infinity, reason: "units_exceed_window" };
      }
      const id = randomUUID();
      return withImmediateTransaction(this.handle.db, () => {
        const now = this.now();
        const bucket = this.readBucket(resource, now);
        const waits: Array<{ until: number; reason: WaitReason }> = [];
        if (bucket.cooldownUntil !== undefined) waits.push({ until: bucket.cooldownUntil, reason: "secondary_cooldown" });
        if (bucket.remaining !== undefined && bucket.remaining < units && bucket.resetsAt !== undefined) {
          waits.push({ until: bucket.resetsAt, reason: "primary_reset" });
        }
        if (window) {
          let needed = windowUnits(bucket) + units - window.limit;
          for (const reservation of bucket.window) {
            if (needed <= 0) break;
            needed -= reservation.units;
            if (needed <= 0) waits.push({ until: reservation.at + window.windowMs, reason: "sliding_window" });
          }
        }
        const block = waits.sort((a, b) => b.until - a.until)[0];
        if (block) return { allowed: false, waitMs: block.until - now, reason: block.reason };

        if (window) bucket.window.push({ id, at: now, units });
        const previousRemaining = bucket.remaining;
        if (previousRemaining !== undefined && previousRemaining >= units) bucket.remaining = previousRemaining - units;
        const charged = bucket.remaining !== previousRemaining;
        if (window || charged) this.writeBucket(resource, bucket, now);
        return {
          allowed: true,
          waitMs: 0,
          reservation: this.makeReservation(resource, units, id, charged, bucket.resetsAt),
        };
      });
    });
  }

  snapshot(resource: QuotaResource): Effect.Effect<SqliteQuotaSnapshot, Error> {
    return sqliteEffect(() => {
      const now = this.now();
      const bucket = this.readBucket(resource, now);
      const window = this.windows[resource];
      const windowRemaining = window ? window.limit - windowUnits(bucket) : undefined;
      const limit = minDefined(bucket.limit, window?.limit);
      const remaining = bucket.cooldownUntil === undefined ? minDefined(bucket.remaining, windowRemaining) : 0;
      const oldest = bucket.window[0];
      const windowReset = window && oldest ? oldest.at + window.windowMs : undefined;
      const primaryExhaustedReset = bucket.remaining === 0 ? bucket.resetsAt : undefined;
      const windowExhaustedReset = window && windowRemaining === 0 ? windowReset : undefined;
      const resetsAt = bucket.cooldownUntil !== undefined
        ? maxDefined(bucket.cooldownUntil, primaryExhaustedReset, windowExhaustedReset)
        : maxDefined(primaryExhaustedReset, windowExhaustedReset) ?? bucket.resetsAt ?? windowReset;
      return { resource, limit, remaining, resetsAt, cooldownUntil: bucket.cooldownUntil };
    });
  }

  updateFromHeaders(update: RateLimitHeaderUpdate): Effect.Effect<void, Error> {
    return sqliteEffect(() => withImmediateTransaction(this.handle.db, () => {
      const now = this.now();
      const bucket = this.readBucket(update.resource, now);
      const resetsAt = nonNegativeInteger(update.resetsAt);
      const remaining = nonNegativeInteger(update.remaining);
      const limit = nonNegativeInteger(update.limit);
      const retryAfter = nonNegativeInteger(update.retryAfterMs);
      const isSecondary = update.secondary === true;
      if (retryAfter || isSecondary) {
        const cooldownMs = retryAfter && retryAfter > 0 ? retryAfter : 60_000;
        bucket.cooldownUntil = maxDefined(bucket.cooldownUntil, nonNegativeInteger(now + cooldownMs));
      }
      const applyPrimary = !isSecondary || (remaining !== undefined && remaining > 0);
      if (applyPrimary && (resetsAt === undefined || (resetsAt > now && (bucket.resetsAt === undefined || resetsAt >= bucket.resetsAt)))) {
        // Responses from concurrent requests can arrive out of order within a primary window.
        bucket.remaining = resetsAt !== undefined && resetsAt !== bucket.resetsAt
          ? remaining
          : minDefined(bucket.remaining, remaining);
        bucket.resetsAt = resetsAt ?? bucket.resetsAt;
        bucket.limit = limit ?? bucket.limit;
      } else if (limit !== undefined) {
        bucket.limit = limit;
      }
      this.writeBucket(update.resource, bucket, now);
    }));
  }

  recordResponseHeaders(
    resource: QuotaResource,
    headers: Headers | Readonly<Record<string, string | undefined>>,
    options: { secondary?: boolean } = {},
  ) {
    const readHeader = (name: string) => headers instanceof Headers
      ? headers.get(name) ?? undefined
      : Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
    const reset = readCount(readHeader("x-ratelimit-reset"));
    const retryAfter = readHeader("retry-after")?.trim();
    const seconds = readCount(retryAfter);
    return Effect.suspend(() => this.updateFromHeaders({
      resource,
      limit: readCount(readHeader("x-ratelimit-limit")),
      remaining: readCount(readHeader("x-ratelimit-remaining")),
      resetsAt: reset === undefined ? undefined : reset * 1_000,
      retryAfterMs: seconds === undefined
        ? (retryAfter ? Math.max(0, Date.parse(retryAfter) - this.now()) : undefined)
        : seconds * 1_000,
      secondary: options.secondary,
    }));
  }

  private makeReservation(resource: QuotaResource, units: number, id: string, charged: boolean, resetsAt?: number): QuotaReservation {
    let released = false;
    return {
      resource,
      units,
      release: () => sqliteEffect(() => {
        if (released || (!charged && !this.windows[resource])) return;
        withImmediateTransaction(this.handle.db, () => {
          const now = this.now();
          const bucket = this.readBucket(resource, now);
          const previousWindowSize = bucket.window.length;
          const previousRemaining = bucket.remaining;
          bucket.window = bucket.window.filter((reservation) => reservation.id !== id);
          if (charged && bucket.remaining !== undefined && bucket.resetsAt === resetsAt) {
            bucket.remaining = Math.min(bucket.remaining + units, bucket.limit ?? Infinity);
          }
          if (bucket.window.length !== previousWindowSize || bucket.remaining !== previousRemaining) this.writeBucket(resource, bucket, now);
        });
        released = true;
      }),
    };
  }

  private readBucket(resource: QuotaResource, now: number): Bucket {
    const row = this.handle.db.prepare("SELECT * FROM quota_buckets WHERE auth_scope_hash = ? AND resource = ?")
      .get(this.authScopeHash, resource);
    if (!row) return { window: [] };
    const reset = row.reset_at_ms as number | null;
    const expired = reset !== null && reset <= now;
    const cooldown = row.cooldown_until_ms as number | null;
    const window = this.windows[resource];
    return {
      limit: row.limit_count as number | null ?? undefined,
      remaining: expired ? undefined : (row.remaining as number | null ?? undefined),
      resetsAt: expired ? undefined : (reset ?? undefined),
      cooldownUntil: cooldown !== null && cooldown > now ? cooldown : undefined,
      window: window ? (JSON.parse(row.window_timestamps_json as string) as WindowReservation[])
        .filter((reservation) => reservation.at + window.windowMs > now)
        .sort((a, b) => a.at - b.at) : [],
    };
  }

  private writeBucket(resource: QuotaResource, bucket: Bucket, now: number): void {
    this.handle.db.prepare(`
      INSERT INTO quota_buckets (auth_scope_hash, resource, limit_count, remaining, reset_at_ms, cooldown_until_ms,
        window_timestamps_json, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (auth_scope_hash, resource) DO UPDATE SET limit_count = excluded.limit_count,
        remaining = excluded.remaining, reset_at_ms = excluded.reset_at_ms, cooldown_until_ms = excluded.cooldown_until_ms,
        window_timestamps_json = excluded.window_timestamps_json, updated_at_ms = excluded.updated_at_ms
    `).run(this.authScopeHash, resource, bucket.limit ?? null, bucket.remaining ?? null, bucket.resetsAt ?? null,
      bucket.cooldownUntil ?? null, JSON.stringify(bucket.window), now);
  }
}

function windowUnits(bucket: Bucket): number {
  return bucket.window.reduce((count, reservation) => count + reservation.units, 0);
}

function minDefined(left?: number, right?: number): number | undefined {
  return left === undefined ? right : right === undefined ? left : Math.min(left, right);
}

function maxDefined(...values: Array<number | undefined>): number | undefined {
  let max: number | undefined;
  for (const value of values) {
    if (value !== undefined && (max === undefined || value > max)) max = value;
  }
  return max;
}

function nonNegativeInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function readCount(value: string | undefined): number | undefined {
  return value !== undefined && /^\d+$/.test(value.trim()) ? nonNegativeInteger(Number(value)) : undefined;
}

export function makeSqliteQuotaCoordinatorLayer(options: SqliteQuotaCoordinatorOptions = {}) {
  return Layer.effect(QuotaCoordinatorPort, Effect.map(scopedResearchDb(options), (handle) => new SqliteQuotaCoordinator(handle, options)));
}
