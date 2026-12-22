import { setTimeout } from "node:timers/promises";
import { Effect } from "effect";
import type { ResearchError } from "../core/errors.js";
import type { QuotaCoordinator, QuotaReservation, QuotaResource, QuotaSnapshot } from "../core/ports/QuotaCoordinator.js";
import { LocalQuotaRefusal } from "../core/ports/ResearchRuntime.js";

export interface RunDeadline {
  deadlineAt?: number;
  now?: () => number;
}

export interface QuotaWaitOptions {
  deadline?: RunDeadline;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

type ReservationDecision =
  | { readonly allowed: true; readonly reservation: QuotaReservation }
  | { readonly allowed: false; readonly waitMs?: number };

const runDeadlines = new WeakMap<object, RunDeadline>();
const blockedCodeSearch = new WeakMap<RunDeadline, {
  callback?: () => Promise<void>;
  invoked: boolean;
  pending?: Promise<void>;
}>();

export function attachRunDeadline(provider: object, holder: RunDeadline): void {
  runDeadlines.set(provider, holder);
}

export function runDeadlineOf(provider: object): RunDeadline | undefined {
  return runDeadlines.get(provider);
}

export function registerBlockedCodeSearch(deadline: RunDeadline, callback: () => Promise<void>): () => void {
  const state = blockedCodeSearch.get(deadline) ?? { invoked: false };
  const registration = () => callback();
  state.callback = registration;
  blockedCodeSearch.set(deadline, state);
  return () => {
    if (state.callback === registration) state.callback = undefined;
  };
}

function runBlockedCodeSearch(deadline: RunDeadline | undefined): Promise<void> | undefined {
  const state = deadline && blockedCodeSearch.get(deadline);
  if (!state) return undefined;
  if (state.invoked || !state.callback) return state.pending;
  state.invoked = true;
  const callback = state.callback;
  state.callback = undefined;
  state.pending = callback().finally(() => { state.pending = undefined; });
  return state.pending;
}

export async function reserveWithWait(
  quota: QuotaCoordinator,
  resource: QuotaResource,
  units: number,
  opts: QuotaWaitOptions = {},
  refusalError?: (snapshot: QuotaSnapshot) => ResearchError & { retryAfterMs?: number },
): Promise<QuotaReservation> {
  const { deadline, signal } = opts;
  const deadlineAt = deadline?.deadlineAt;
  const now = opts.now ?? deadline?.now ?? Date.now;
  const readSnapshot = () => Effect.runPromise(quota.snapshot(resource).pipe(Effect.orElseSucceed(() => undefined)));
  // SQLite can block past the deadline. Keep any grant received that late counted conservatively.
  const checkDeadline = () => {
    if (deadlineAt !== undefined && now() >= deadlineAt) {
      throw new LocalQuotaRefusal(`GitHub quota wait for ${resource} reached the run deadline.`);
    }
  };
  const tryReserve = (): Effect.Effect<ReservationDecision, Error> =>
    deadlineAt !== undefined && quota.tryReserveWithWait
      ? quota.tryReserveWithWait(resource, units)
      : Effect.map(quota.reserve(resource, units), (reservation) => reservation
        ? { allowed: true, reservation }
        : { allowed: false });

  for (;;) {
    signal?.throwIfAborted();
    checkDeadline();
    const attempt = await Effect.runPromise(tryReserve());
    if (!attempt.allowed) signal?.throwIfAborted();
    checkDeadline();
    if (attempt.allowed) return attempt.reservation;

    const pending = resource === "code_search" ? runBlockedCodeSearch(deadline) : undefined;
    if (pending) {
      await pending;
      continue;
    }

    const { waitMs } = attempt;
    if (deadlineAt === undefined || waitMs === undefined) {
      const snapshot = await readSnapshot();
      signal?.throwIfAborted();
      checkDeadline();
      const legacy = snapshot && refusalError?.(snapshot);
      const cooldownUntil = snapshot?.cooldownUntil;
      throw new LocalQuotaRefusal(legacy?.message ?? `Provider quota unavailable for ${resource}.`, {
        recoverable: legacy?.recoverable,
        suggestedAction: legacy?.suggestedAction,
        resetsAt: snapshot?.resetsAt,
        retryAfterMs: legacy?.retryAfterMs ?? (
          cooldownUntil === undefined ? undefined : Math.max(0, cooldownUntil - now())
        ),
      });
    }
    if (!(now() + waitMs < deadlineAt)) {
      const snapshot = await readSnapshot();
      signal?.throwIfAborted();
      throw new LocalQuotaRefusal(
        `GitHub quota for ${resource} requires a ${waitMs} ms wait, which reaches or exceeds the run deadline (${new Date(deadlineAt).toUTCString()}).`,
        { resetsAt: snapshot?.resetsAt, retryAfterMs: waitMs },
      );
    }
    if (opts.sleep) {
      await sleepWithSignal(opts.sleep, waitMs, signal);
    } else {
      await setTimeout(waitMs, undefined, { signal });
    }
  }
}

function sleepWithSignal(sleep: NonNullable<QuotaWaitOptions["sleep"]>, ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return sleep(ms, signal);
    }).then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
