import { expect, it, vi } from "vitest";
import { MockEvidenceProvider } from "../src/adapters/MockEvidenceProvider.js";
import { FileResearchCache } from "../src/cache/FileResearchCache.js";
import { executeBrief } from "../src/core/brief/executeBrief.js";
import { findImplementations } from "../src/core/contracts/findImplementations.js";
import type { QuotaSnapshot } from "../src/core/ports/QuotaCoordinator.js";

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
