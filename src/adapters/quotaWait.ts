import { setTimeout } from "node:timers/promises";
import { Effect } from "effect";
import { ResearchError } from "../core/errors.js";
import type { QuotaCoordinator, QuotaReservation, QuotaResource, QuotaSnapshot } from "../core/ports/QuotaCoordinator.js";

export interface RunDeadline {
  deadlineAt?: number;
}

export interface QuotaWaitOptions {
  deadline?: RunDeadline;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const runDeadlines = new WeakMap<object, RunDeadline>();

export function attachRunDeadline(provider: object, holder: RunDeadline): void {
  runDeadlines.set(provider, holder);
}

export function runDeadlineOf(provider: object): RunDeadline | undefined {
  return runDeadlines.get(provider);
}

export async function reserveWithWait(
  quota: QuotaCoordinator,
  resource: QuotaResource,
  units: number,
  opts: QuotaWaitOptions = {},
  refusalError?: (snapshot: QuotaSnapshot) => ResearchError,
): Promise<QuotaReservation> {
  const deadlineAt = opts.deadline?.deadlineAt;
  if (deadlineAt === undefined || !quota.tryReserveWithWait) {
    const reservation = await Effect.runPromise(quota.reserve(resource, units));
    if (reservation) return reservation;
    if (refusalError) throw refusalError(await Effect.runPromise(quota.snapshot(resource)));
    throw new ResearchError("rate_limited", `Provider quota unavailable for ${resource}.`);
  }

  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? setTimeout;
  for (;;) {
    const attempt = await Effect.runPromise(quota.tryReserveWithWait(resource, units));
    if (attempt.allowed) return attempt.reservation;
    if (!(now() + attempt.waitMs < deadlineAt)) {
      throw new ResearchError(
        "rate_limited",
        `GitHub quota for ${resource} requires a ${attempt.waitMs} ms wait, which reaches or exceeds the run deadline (${new Date(deadlineAt).toUTCString()}).`,
      );
    }
    await sleep(attempt.waitMs);
  }
}
