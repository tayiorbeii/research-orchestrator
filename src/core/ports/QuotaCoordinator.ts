import { Context } from "effect";
import type { Effect } from "effect";

export type QuotaResource = "core" | "search" | "code_search" | "graphql";

export interface QuotaReservation {
  readonly resource: QuotaResource;
  readonly units: number;
  release(): Effect.Effect<void, Error>;
}

export interface QuotaSnapshot {
  readonly resource: QuotaResource;
  readonly limit?: number;
  readonly remaining?: number;
  /** Unix timestamp in milliseconds. */
  readonly resetsAt?: number;
  /** Unix timestamp in milliseconds. */
  readonly cooldownUntil?: number;
}

export interface RateLimitHeaderUpdate extends QuotaSnapshot {
  readonly retryAfterMs?: number;
  readonly secondary?: boolean;
}

export interface QuotaCoordinator {
  reserve(resource: QuotaResource, units: number): Effect.Effect<QuotaReservation | undefined, Error>;
  tryReserveWithWait?(resource: QuotaResource, units: number): Effect.Effect<
    | { readonly allowed: true; readonly reservation: QuotaReservation }
    | { readonly allowed: false; readonly waitMs: number; readonly reason: string },
    Error
  >;
  snapshot(resource: QuotaResource): Effect.Effect<QuotaSnapshot, Error>;
  updateFromHeaders(update: RateLimitHeaderUpdate): Effect.Effect<void, Error>;
}

export const QuotaCoordinatorPort = Context.Reference<QuotaCoordinator | null>(
  "research-orchestrator/QuotaCoordinator",
  { defaultValue: () => null },
);
