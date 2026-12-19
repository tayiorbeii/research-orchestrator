import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { GitHubEvidenceProvider } from "../src/adapters/GitHubEvidenceProvider.js";
import { GhApi } from "../src/adapters/github-gh/ghApi.js";
import { reserveWithWait } from "../src/adapters/quotaWait.js";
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

it.each(["REST", "gh"] as const)("aborts a waiting %s search without starting a request", async (transport) => {
  const f = fixture(1_201);
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const quotaWait = {
    ...f.options, signal: controller.signal,
    sleep: (ms: number) => { entered.resolve(); return f.sleep(ms).then(() => new Promise<void>(() => {})); },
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
  const fetchImpl = vi.fn(async () => Response.json({ items: [] }));
  const provider = new GitHubEvidenceProvider({ quota: f.quota, quotaWait: f.options, fetchImpl });
  f.options.deadline.deadlineAt = 1_201;
  await expect(provider.searchCode([{ id: "probe", query: "example", kind: "high_precision", rationale: "", expectedSignals: [] }]))
    .resolves.toEqual([]);
  expect(f.sleep).toHaveBeenCalledExactlyOnceWith(f.waitMs);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(f.sleep.mock.invocationCallOrder[0]).toBeLessThan(fetchImpl.mock.invocationCallOrder[0]!);
});
