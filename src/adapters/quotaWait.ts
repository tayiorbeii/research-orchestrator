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
  signal?: AbortSignal;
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
  const { signal } = opts;
  signal?.throwIfAborted();
  const deadlineAt = opts.deadline?.deadlineAt;
  if (deadlineAt === undefined || !quota.tryReserveWithWait) {
    const reservation = await Effect.runPromise(quota.reserve(resource, units));
    if (reservation) return reservation;
    if (refusalError) throw refusalError(await Effect.runPromise(quota.snapshot(resource)));
    throw new ResearchError("rate_limited", `Provider quota unavailable for ${resource}.`);
  }

  const now = opts.now ?? Date.now;
  for (;;) {
    const attempt = await Effect.runPromise(quota.tryReserveWithWait(resource, units));
    if (attempt.allowed) return attempt.reservation;
    if (!(now() + attempt.waitMs < deadlineAt)) {
      throw new ResearchError(
        "rate_limited",
        `GitHub quota for ${resource} requires a ${attempt.waitMs} ms wait, which reaches or exceeds the run deadline (${new Date(deadlineAt).toUTCString()}).`,
      );
    }
    if (opts.sleep) {
      await sleepWithSignal(opts.sleep, attempt.waitMs, signal);
    } else {
      await setTimeout(attempt.waitMs, undefined, { signal });
    }
    signal?.throwIfAborted();
    if (now() >= deadlineAt) {
      throw new ResearchError("rate_limited", `GitHub quota wait for ${resource} reached the run deadline.`);
    }
  }
}

function sleepWithSignal(sleep: (ms: number) => Promise<void>, ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return sleep(ms);
    }).then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
