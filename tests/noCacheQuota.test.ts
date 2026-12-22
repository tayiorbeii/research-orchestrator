import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { scopedInMemoryResearchDb } from "../src/adapters/sqlite-store/db.js";
import type { SearchProbe } from "../src/core/ports/EvidenceProvider.js";
import type { QuotaCoordinator } from "../src/core/ports/QuotaCoordinator.js";
import { LocalQuotaRefusal } from "../src/core/ports/ResearchRuntime.js";
import { findImplementations } from "../src/mcp/tools/findImplementations.js";
import { findQuotaHooks, resolveManagedEvidenceProvider, type LiveLayerOptions } from "../src/surfaces/layers.js";

const start = 100_000;
const reset = 105_000;
const repo = "example/project";
const probes: SearchProbe[] = [
  { id: "package", query: "package", kind: "high_precision", rationale: "", expectedSignals: [] },
];

function fixture(mode: "github" | "gh", root: string) {
  let now = start;
  const events: string[] = [];
  const responseBody = (endpoint: string) => {
    events.push(endpoint);
    return endpoint.startsWith("repos/")
      ? { full_name: repo, owner: { login: "example" }, name: "project", private: false, visibility: "public" }
      : { items: [], total_count: 0, incomplete_results: false };
  };
  const auth = vi.fn();
  const transport = mode === "gh"
    ? { ghRunner: { async run(args: readonly string[]) {
        if (args[0] === "auth") {
          auth(args);
          return { stdout: Buffer.alloc(0), exitCode: 0 };
        }
        const body = JSON.stringify(responseBody(args[4]!.replace(/^\//, "")));
        return { stdout: Buffer.from(`HTTP/2 200\r\nContent-Type: application/json\r\n\r\n${body}`), exitCode: 0 };
      } } }
    : { fetchImpl: (async (url) => Response.json(responseBody(new URL(String(url)).pathname.slice(1)))) as typeof fetch };
  const sleep = vi.fn(async (ms: number) => {
    events.push("sleep");
    now += ms;
  });
  const options: LiveLayerOptions = {
    ...transport, cacheDir: join(root, "unused-cache"), noCache: true, quotaTiming: { now: () => now, sleep },
  };
  return { options, events, sleep, auth };
}

async function exhaustCodeSearch(provider: object, resetsAt = reset) {
  const { quotaCoordinator } = provider as { quotaCoordinator: QuotaCoordinator };
  await Effect.runPromise(quotaCoordinator.updateFromHeaders({
    resource: "code_search", limit: 10, remaining: 0, resetsAt,
  }));
}

it("opens an actual in-memory database and closes it with the Effect scope", async () => {
  const handle = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const handle = yield* scopedInMemoryResearchDb();
    expect(handle.db.prepare("PRAGMA database_list").all()).toMatchObject([{ name: "main", file: "" }]);
    expect(handle.db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "memory" });
    expect(handle.db.isOpen).toBe(true);
    return handle;
  })));
  expect(handle.db.isOpen).toBe(false);
});

it.each(["github", "gh"] as const)("keeps uncached %s quota per provider scope and runs core work before search waits", async (mode) => {
  const root = mkdtempSync(join(tmpdir(), "research-quota-test-"));
  const f = fixture(mode, root);
  try {
    const managed = await resolveManagedEvidenceProvider({ ...f.options, mode });
    const hooks = findQuotaHooks(managed.provider);
    try {
      expect(hooks.quotaNow?.()).toBe(start);
      if (mode === "gh") expect(f.auth).toHaveBeenCalledExactlyOnceWith(["auth", "status", "--hostname", "github.com"]);
      expect(hooks.quotaSnapshot?.()).toMatchObject({ remaining: 10 });
      await exhaustCodeSearch(managed.provider);
      expect(hooks.quotaSnapshot?.()).toMatchObject({ remaining: 0, resetsAt: reset });
      hooks.onDeadline?.(reset + 1);

      const callback = vi.fn(async () => {
        expect(f.events).toEqual([`repos/${repo}`]);
        await managed.provider.getRepoMetadata({ repo });
      });
      hooks.registerBlockedCodeSearch!(callback);
      await managed.provider.getRepoMetadata({ repo });
      expect(callback).not.toHaveBeenCalled();
      await expect(managed.provider.searchCode(probes)).resolves.toEqual([]);
      expect(callback).toHaveBeenCalledOnce();
      expect(f.events).toEqual([`repos/${repo}`, `repos/${repo}`, "sleep", "search/code"]);
      expect(f.sleep).toHaveBeenCalledExactlyOnceWith(reset - start);
      expect(hooks.quotaNow?.()).toBe(reset);
      expect(hooks.quotaSnapshot?.()).toMatchObject({ remaining: 9 });

      const newCallback = vi.fn(async () => {});
      hooks.registerBlockedCodeSearch!(newCallback);
      await exhaustCodeSearch(managed.provider, reset + 1_000);
      await expect(managed.provider.searchCode(probes)).rejects.toBeInstanceOf(LocalQuotaRefusal);
      expect(newCallback).not.toHaveBeenCalled();
    } finally {
      await managed.close();
    }
    expect(() => hooks.quotaSnapshot?.()).toThrow();

    const fresh = await resolveManagedEvidenceProvider({ ...f.options, mode });
    try {
      expect(findQuotaHooks(fresh.provider).quotaSnapshot?.()).toMatchObject({ remaining: 10, resetsAt: undefined });
      await expect(fresh.provider.searchCode(probes)).resolves.toEqual([]);
      expect(f.events.slice(-2)).toEqual(["search/code", "search/code"]);
    } finally {
      await fresh.close();
    }
    expect(readdirSync(root)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["github", "gh"] as const)("refuses an uncached %s search if reset reaches the deadline and skips run persistence", async (mode) => {
  const root = mkdtempSync(join(tmpdir(), "research-quota-test-"));
  const f = fixture(mode, root);
  try {
    const managed = await resolveManagedEvidenceProvider({ ...f.options, mode });
    const hooks = findQuotaHooks(managed.provider);
    try {
      const callback = vi.fn(async () => {});
      hooks.registerBlockedCodeSearch!(callback);
      await exhaustCodeSearch(managed.provider);
      hooks.onDeadline?.(reset);
      await expect(managed.provider.searchCode(probes)).rejects.toMatchObject({
        name: "LocalQuotaRefusal", code: "rate_limited", resetsAt: reset, retryAfterMs: reset - start,
      });
      expect(callback).toHaveBeenCalledOnce();
      expect(f.sleep).not.toHaveBeenCalled();
      expect(f.events).toEqual([]);
    } finally {
      await managed.close();
    }

    await findImplementations({
      goal: "Build a Next.js + Convex app with email magic links via Resend.", mode, noCache: true,
    }, {}, f.options);
    expect(f.events).toContain("search/code");
    expect(readdirSync(root)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
