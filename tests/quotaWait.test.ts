import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { GitHubEvidenceProvider } from "../src/adapters/GitHubEvidenceProvider.js";
import { GhApi } from "../src/adapters/github-gh/ghApi.js";
import { registerBlockedCodeSearch, reserveWithWait } from "../src/adapters/quotaWait.js";
import { LocalQuotaRefusal } from "../src/core/ports/ResearchRuntime.js";
import type { QuotaCoordinator, QuotaReservation, QuotaResource } from "../src/core/ports/QuotaCoordinator.js";

function fixture(deadlineAt?: number) {
  let time = 1_000;
  const waitMs = 200;
  const readyAt = time + waitMs;
  const reservation: QuotaReservation = { resource: "code_search", units: 1, release: () => Effect.void };
  const reserve = vi.fn(() => Effect.succeed(time >= readyAt ? reservation : undefined));
  const tryReserveWithWait = vi.fn(() => Effect.succeed(time >= readyAt
    ? { allowed: true as const, waitMs: 0 as const, reservation }
    : { allowed: false as const, waitMs: readyAt - time, reason: "sliding_window" }));
  const quota: QuotaCoordinator = {
    reserve, tryReserveWithWait,
    snapshot: (resource: QuotaResource) => Effect.succeed({ resource, remaining: 0 }),
    updateFromHeaders: () => Effect.void,
  };
  const sleep = vi.fn(async (ms: number) => { time += ms; });
  const options = { deadline: { deadlineAt }, now: () => time, sleep };
  return { quota, options, reserve, tryReserveWithWait, sleep, reservation, waitMs };
}

it("waits for quota and retries within the deadline", async () => {
  const f = fixture(1_201);
  await expect(reserveWithWait(f.quota, "code_search", 1, f.options)).resolves.toBe(f.reservation);
  expect(f.tryReserveWithWait).toHaveBeenCalledTimes(2);
  expect(f.sleep).toHaveBeenCalledExactlyOnceWith(f.waitMs);
  expect(f.reserve).not.toHaveBeenCalled();
});

it("awaits the blocked-search callback before making a fresh reservation", async () => {
  const f = fixture(1_201);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const callback = vi.fn(async () => {
    entered.resolve();
    await finish.promise;
  });
  registerBlockedCodeSearch(f.options.deadline, callback);
  const pending = reserveWithWait(f.quota, "code_search", 1, f.options);
  await entered.promise;
  expect(f.tryReserveWithWait).toHaveBeenCalledTimes(1);
  expect(f.sleep).not.toHaveBeenCalled();
  finish.resolve();
  await expect(pending).resolves.toBe(f.reservation);
  expect(callback).toHaveBeenCalledOnce();
  expect(f.tryReserveWithWait).toHaveBeenCalledTimes(3);
  expect(f.sleep).toHaveBeenCalledExactlyOnceWith(f.waitMs);
});

it("runs the callback only for a blocked code-search reservation", async () => {
  const f = fixture(1_200);
  const callback = vi.fn(async () => {});
  registerBlockedCodeSearch(f.options.deadline, callback);
  await expect(reserveWithWait(f.quota, "core", 1, f.options)).rejects.toBeInstanceOf(LocalQuotaRefusal);
  expect(callback).not.toHaveBeenCalled();

  f.tryReserveWithWait.mockReturnValueOnce(Effect.succeed({ allowed: true, waitMs: 0, reservation: f.reservation }));
  await expect(reserveWithWait(f.quota, "code_search", 1, f.options)).resolves.toBe(f.reservation);
  expect(callback).not.toHaveBeenCalled();

  await expect(reserveWithWait(f.quota, "code_search", 1, f.options)).rejects.toBeInstanceOf(LocalQuotaRefusal);
  expect(callback).toHaveBeenCalledOnce();
});

it.each(["deadline", "cancel"] as const)("rechecks %s after the blocked-search callback", async (stop) => {
  const f = fixture(1_200);
  const controller = new AbortController();
  const abortReason = new DOMException("Fixture cancelled", "AbortError");
  let now = 1_000;
  registerBlockedCodeSearch(f.options.deadline, async () => {
    if (stop === "cancel") controller.abort(abortReason);
    else now = 1_200;
  });
  const pending = reserveWithWait(f.quota, "code_search", 1, { ...f.options, now: () => now, signal: controller.signal });
  if (stop === "cancel") {
    await expect(pending).rejects.toBe(abortReason);
  } else {
    await expect(pending).rejects.toBeInstanceOf(LocalQuotaRefusal);
  }
  expect(f.tryReserveWithWait).toHaveBeenCalledTimes(1);
  expect(f.sleep).not.toHaveBeenCalled();
});

it("exposes only bounded reset and retry timing on local refusals", () => {
  const refusal = new LocalQuotaRefusal("Quota unavailable.", { resetsAt: Infinity, retryAfterMs: 100 });
  expect(refusal.resetsAt).toBeUndefined();
  expect(refusal.toJSON()).toEqual({ code: "rate_limited", message: "Quota unavailable.", recoverable: true, retryAfterMs: 100 });
  const invalid = new LocalQuotaRefusal("Quota unavailable.", { resetsAt: Number.MAX_VALUE, retryAfterMs: -1 });
  expect(invalid.resetsAt).toBeUndefined();
  expect(invalid.retryAfterMs).toBeUndefined();
});

it("keeps a known local block typed if reading its timing fails", async () => {
  const f = fixture(1_200);
  const quota = { ...f.quota, snapshot: () => Effect.fail(new Error("Snapshot unavailable")) };
  await expect(reserveWithWait(quota, "code_search", 1, f.options)).rejects.toMatchObject({
    name: "LocalQuotaRefusal", code: "rate_limited", retryAfterMs: f.waitMs,
  });
});

it.each([1_199, 1_200])("fails immediately if the wait would reach or pass the deadline %i", async (deadlineAt) => {
  const f = fixture(deadlineAt);
  await expect(reserveWithWait(f.quota, "code_search", 1, f.options))
    .rejects.toMatchObject({ code: "rate_limited", message: expect.stringMatching(/200 ms.*deadline/) });
  expect(f.tryReserveWithWait).toHaveBeenCalledTimes(1);
  expect(f.sleep).not.toHaveBeenCalled();
});

it("makes one immediate reserve attempt when no deadline is set", async () => {
  const f = fixture();
  await expect(reserveWithWait(f.quota, "code_search", 1, f.options)).rejects.toMatchObject({ code: "rate_limited" });
  expect(f.reserve).toHaveBeenCalledExactlyOnceWith("code_search", 1);
  expect(f.tryReserveWithWait).not.toHaveBeenCalled();
  expect(f.sleep).not.toHaveBeenCalled();
});

it("rejects an overslept quota wait before retrying the reservation", async () => {
  const f = fixture(1_201);
  const sleep = (ms: number) => f.sleep(ms + 2);
  await expect(reserveWithWait(f.quota, "code_search", 1, { ...f.options, sleep }))
    .rejects.toMatchObject({ code: "rate_limited" });
  expect(f.tryReserveWithWait).toHaveBeenCalledTimes(1);
});

it("skips the reservation when the deadline has already elapsed", async () => {
  const f = fixture(1_000);
  await expect(reserveWithWait(f.quota, "code_search", 1, f.options))
    .rejects.toMatchObject({ code: "rate_limited" });
  expect(f.tryReserveWithWait).not.toHaveBeenCalled();
});

it.each(["REST", "gh"] as const)("keeps a late %s grant accounted for without sending a request", async (transport) => {
  const f = fixture(1_100);
  let now = 1_000;
  const release = vi.fn(() => Effect.void);
  const reservation = { ...f.reservation, release };
  const tryReserveWithWait = () => Effect.sync(() => {
    now = 1_100;
    return { allowed: true as const, waitMs: 0 as const, reservation };
  });
  const quota = { ...f.quota, tryReserveWithWait: transport === "gh" ? tryReserveWithWait : undefined,
    reserve: () => Effect.map(tryReserveWithWait(), (attempt) => attempt.reservation) };
  const quotaWait = { ...f.options, now: () => now };
  const run = vi.fn(async () => ({ stdout: Buffer.from("HTTP/2 200\r\nContent-Type: application/json\r\n\r\n{}"), exitCode: 0 }));
  const fetchImpl = vi.fn(async () => Response.json({}));
  const pending = transport === "gh"
    ? new GhApi({ quota, quotaWait, runner: { run } }).request("search/code", [], "code_search")
    : new GitHubEvidenceProvider({ quota, quotaWait, fetchImpl }).checkAuth();
  await expect(pending).rejects.toBeInstanceOf(LocalQuotaRefusal);
  expect(release).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("passes cancellation to the custom sleeper so it can clear its timer", async () => {
  const f = fixture(1_201);
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const cleared = vi.fn();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sleep = vi.fn((ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      cleared();
      reject(signal.reason);
    }, { once: true });
    entered.resolve();
  }));
  try {
    const pending = reserveWithWait(f.quota, "code_search", 1, { ...f.options, sleep, signal: controller.signal });
    await entered.promise;
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(cleared).toHaveBeenCalledOnce();
    expect(sleep).toHaveBeenCalledWith(f.waitMs, controller.signal);
  } finally {
    clearTimeout(timer);
  }
});

it.each(["REST", "gh"] as const)("aborts a waiting %s search without starting a request", async (transport) => {
  const f = fixture(1_201);
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const quotaWait = {
    ...f.options, signal: controller.signal,
    sleep: async (ms: number, signal?: AbortSignal) => {
      await f.sleep(ms);
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        entered.resolve();
      });
    },
  };
  const run = vi.fn(async () => ({ stdout: Buffer.from("HTTP/2 200\r\nContent-Type: application/json\r\n\r\n{}"), exitCode: 0 }));
  const fetchImpl = vi.fn(async () => Response.json({ items: [] }));
  const pending = transport === "REST"
    ? new GitHubEvidenceProvider({ quota: f.quota, quotaWait, fetchImpl }).searchCode([
        { id: "probe", query: "example", kind: "high_precision", rationale: "", expectedSignals: [] },
      ])
    : new GhApi({ quota: f.quota, quotaWait, runner: { run } }).request("search/code", [], "code_search");
  await entered.promise;
  controller.abort();
  await expect(Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 100))]))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(f.tryReserveWithWait).toHaveBeenCalledTimes(1);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("falls back to reserve when the coordinator provides no wait estimate", async () => {
  const f = fixture(1_201);
  const quota = { ...f.quota, tryReserveWithWait: undefined };
  await expect(reserveWithWait(quota, "code_search", 1, f.options)).rejects.toMatchObject({ code: "rate_limited" });
  expect(f.reserve).toHaveBeenCalledExactlyOnceWith("code_search", 1);
  expect(f.sleep).not.toHaveBeenCalled();
});

it("waits before launching gh when quota is temporarily exhausted", async () => {
  const f = fixture();
  const run = vi.fn(async () => ({ stdout: Buffer.from("HTTP/2 200\r\nContent-Type: application/json\r\n\r\n{}"), exitCode: 0 }));
  const api = new GhApi({ quota: f.quota, quotaWait: f.options, runner: { run } });
  f.options.deadline.deadlineAt = 1_201;
  await expect(api.request("search/code", [], "code_search")).resolves.toMatchObject({ status: 200 });
  expect(f.sleep).toHaveBeenCalledExactlyOnceWith(f.waitMs);
  expect(run).toHaveBeenCalledTimes(1);
  expect(f.sleep.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]!);
});

it("waits before fetching REST code search when quota is temporarily exhausted", async () => {
  const f = fixture();
  const fetchImpl = vi.fn(async () => Response.json({ items: [], total_count: 0, incomplete_results: false }));
  const provider = new GitHubEvidenceProvider({ quota: f.quota, quotaWait: f.options, fetchImpl });
  f.options.deadline.deadlineAt = 1_201;
  await expect(provider.searchCode([{ id: "probe", query: "example", kind: "high_precision", rationale: "", expectedSignals: [] }]))
    .resolves.toEqual([]);
  expect(f.sleep).toHaveBeenCalledExactlyOnceWith(f.waitMs);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(f.sleep.mock.invocationCallOrder[0]).toBeLessThan(fetchImpl.mock.invocationCallOrder[0]!);
});
