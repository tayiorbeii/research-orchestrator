import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { setTimeout as delay } from "node:timers/promises";
import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { GitHubEvidenceProvider } from "../src/adapters/GitHubEvidenceProvider.js";
import { MockEvidenceProvider } from "../src/adapters/MockEvidenceProvider.js";
import { SqliteQuotaCoordinator, type CachedEvidenceProvider } from "../src/adapters/sqlite-store/index.js";
import { FileResearchCache } from "../src/cache/FileResearchCache.js";
import { executeBrief } from "../src/core/brief/executeBrief.js";
import { findImplementations } from "../src/core/contracts/findImplementations.js";
import type { QuotaSnapshot } from "../src/core/ports/QuotaCoordinator.js";
import { createServer } from "../src/mcp/server.js";
import { findQuotaHooks, resolveManagedEvidenceProvider } from "../src/surfaces/layers.js";

const now = 100_000;
const input = { goal: "Find examples of a package declaration.", mode: "mock", noCache: true } as const;

it("sets each run deadline before looking at quota or executing the brief", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const onDeadline = vi.fn();
  const quotaSnapshot = vi.fn((): QuotaSnapshot => ({ resource: "code_search", remaining: 0, limit: 10, resetsAt: now + 12_400 }));
  const run = vi.fn(executeBrief);
  const deps = { provider: new MockEvidenceProvider(), runs: new FileResearchCache(), onDeadline, quotaSnapshot, executeBrief: run };
  try {
    await findImplementations({ ...input, budgetOverrides: { deadlineMs: 10_000 } }, deps);
    expect(onDeadline).toHaveBeenNthCalledWith(1, now + 10_000);
    expect(onDeadline.mock.invocationCallOrder[0]).toBeLessThan(quotaSnapshot.mock.invocationCallOrder[0]!);
    expect(quotaSnapshot.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]!);
    expect(stderr).toHaveBeenCalledExactlyOnceWith("[research-orchestrator] quota: code_search 0/10 remaining, resets in 13s; reset is after this run's deadline — stagger parallel runs (≤2 live runs per GitHub identity)\n");

    await findImplementations({ ...input, budgetOverrides: { deadlineMs: 20_000 } }, deps);
    expect(onDeadline).toHaveBeenNthCalledWith(2, now + 20_000);
    expect(stderr).toHaveBeenNthCalledWith(2, "[research-orchestrator] quota: code_search 0/10 remaining, resets in 13s\n");
  } finally {
    clock.mockRestore();
    stderr.mockRestore();
  }
});

it("prints only known code-search quota and tolerates a failed snapshot", async () => {
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const quotaSnapshot = vi.fn<() => QuotaSnapshot>()
    .mockReturnValueOnce({ resource: "code_search", limit: 10 })
    .mockReturnValueOnce({ resource: "search", remaining: 5, limit: 30 })
    .mockImplementationOnce(() => { throw new Error("Quota snapshot unavailable"); })
    .mockReturnValueOnce({ resource: "code_search", remaining: 8, limit: 10 });
  const deps = { provider: new MockEvidenceProvider(), runs: new FileResearchCache(), quotaSnapshot };
  try {
    for (let invocation = 0; invocation < 4; invocation += 1) await findImplementations(input, deps);
    expect(stderr).toHaveBeenCalledExactlyOnceWith("[research-orchestrator] quota: code_search 8/10 remaining\n");
  } finally {
    stderr.mockRestore();
  }
});

it("keeps replacement registrations and rechecks the cached coordinator with the hook clock", async () => {
  let clock = now;
  const resetsAt = now + 5_000;
  const fetchImpl = vi.fn(async () => Response.json({ items: [], total_count: 0, incomplete_results: false }));
  const sleep = vi.fn(async () => {});
  const managed = await resolveManagedEvidenceProvider({ fetchImpl, quotaTiming: { now: () => clock, sleep } });
  try {
    const hooks = findQuotaHooks(managed.provider);
    const register = hooks.registerBlockedCodeSearch!;
    const removed = vi.fn(async () => {});
    register(removed)();
    const callback = vi.fn(async () => {
      expect(hooks.quotaSnapshot?.()?.remaining).toBe(0);
      expect(fetchImpl).not.toHaveBeenCalled();
      clock = resetsAt;
    });
    const unregisterOld = register(callback);
    register(callback);
    unregisterOld();
    hooks.onDeadline?.(resetsAt + 1);
    const { quotaCoordinator } = managed.provider as CachedEvidenceProvider;
    await Effect.runPromise(quotaCoordinator.updateFromHeaders({
      resource: "code_search", remaining: 0, resetsAt,
    }));
    const probes = [{ id: "quota-probe", query: "quota-probe", kind: "high_precision" as const, rationale: "", expectedSignals: [] }];
    await expect(managed.provider.searchCode(probes)).resolves.toEqual([]);
    expect(removed).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledOnce();
    expect(hooks.quotaNow?.()).toBe(resetsAt);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  } finally {
    await managed.close();
  }
});

it.each([
  ["research.find", "cancel", false],
  ["research.findImplementations", "cancel", false],
  ["research.find", "timeout", false],
  ["research.find", "cancel", true],
] as const)("stops %s quota retries on MCP %s with noCache=%s", async (name, stop, noCache) => {
  const entered = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<unknown>();
  const reserve = vi.spyOn(SqliteQuotaCoordinator.prototype, "tryReserveWithWait").mockImplementation(() => {
    entered.resolve();
    return Effect.succeed({ allowed: false, waitMs: 2_000, reason: "sliding_window" });
  });
  const original = GitHubEvidenceProvider.prototype.searchCode;
  const search = vi.spyOn(GitHubEvidenceProvider.prototype, "searchCode").mockImplementation(async function (
    this: GitHubEvidenceProvider, probes,
  ) {
    try {
      const result = await original.call(this, probes);
      settled.resolve(undefined);
      return result;
    } catch (error) {
      settled.resolve(error);
      throw error;
    }
  });
  const fetchImpl = vi.fn(async () => Response.json({ items: [] }));
  const server = createServer({ fetchImpl, timeoutMsFor: () => 500 });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const controller = new AbortController();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const reply = client.callTool({ name, arguments: {
      goal: "Build a Next.js + Convex app with email magic links via Resend.",
      noCache,
    } }, undefined, { signal: controller.signal });
    const outcome = reply.then((result) => ({ result }), (error: unknown) => ({ error }));
    expect(await Promise.race([entered.promise.then(() => "waiting"), outcome])).toBe("waiting");
    if (stop === "cancel") controller.abort();
    else await vi.advanceTimersByTimeAsync(500);
    expect(await outcome).toMatchObject({ error: stop === "cancel"
      ? { code: ErrorCode.RequestTimeout } : { code: ErrorCode.InternalError, message: expect.stringContaining("timed out") } });
    expect(await Promise.race([settled.promise, delay(500)]))
      .toMatchObject({ name: "AbortError" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(reserve).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    controller.abort();
    await client.close();
    search.mockRestore();
    reserve.mockRestore();
  }
}, 10_000);
