import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { CachedEvidenceProvider } from "../src/adapters/sqlite-store/CachedEvidenceProvider.js";
import { resolveManagedEvidenceProvider } from "../src/surfaces/layers.js";

const childScript = `
  import { once } from "node:events";
  import { Effect } from "effect";
  const { openResearchDb, SqliteQuotaCoordinator } = await import(process.argv[1]);
  process.once("message", async () => {
    const handle = openResearchDb({ dbPath: process.argv[2] });
    const coordinator = new SqliteQuotaCoordinator(handle, { authScopeHash: "gh:example.invalid:anon" });
    let granted = 0;
    try {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const reservation = Effect.runSync(coordinator.reserve("code_search", 1));
        if (reservation) granted += 1;
        if (attempt < 11) {
          const next = once(process, "message");
          process.send("attempted");
          await next;
        }
      }
    } finally {
      handle.close();
    }
    console.log(JSON.stringify({ granted, denied: 12 - granted }));
    process.disconnect();
  });
  process.send("ready");
`;

function startChild(dbPath: string) {
  const adapter = new URL("../src/adapters/sqlite-store/index.ts", import.meta.url).href;
  const processHandle = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", childScript, adapter, dbPath], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    timeout: 10_000,
  });
  let stdout = "";
  let stderr = "";
  processHandle.stdout!.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  processHandle.stderr!.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const closed = once(processHandle, "close");
  const receive = () => Promise.race([
    once(processHandle, "message").then(([message]) => message),
    closed.then(([code]) => { throw new Error(`Quota child closed before replying (${code}): ${stderr}`); }),
  ]);
  const done = closed.then(([code, signal]) => {
    if (code !== 0) throw new Error(`Quota child failed (${code ?? signal}): ${stderr}`);
    expect(stderr).not.toMatch(/SQLITE_BUSY|database is locked/i);
    return JSON.parse(stdout) as { granted: number; denied: number };
  });
  return { processHandle, receive, done };
}

it("coordinates 24 reservations across two OS processes without exceeding 10 code-search calls", async () => {
  const root = mkdtempSync(join(tmpdir(), "research-quota-test-"));
  const dbPath = join(root, "shared.sqlite");
  const left = startChild(dbPath);
  const right = startChild(dbPath);
  const children = [left, right];
  const counts = Promise.all([left.done, right.done]);
  try {
    expect(await Promise.race([Promise.all(children.map((child) => child.receive())), counts])).toEqual(["ready", "ready"]);
    // Start each pair together so both children compete during the available quota.
    for (let round = 0; round < 11; round += 1) {
      const replies = Promise.all(children.map((child) => child.receive()));
      for (const child of children) child.processHandle.send("reserve");
      expect(await Promise.race([replies, counts])).toEqual(["attempted", "attempted"]);
    }
    for (const child of children) child.processHandle.send("reserve");
    const [first, second] = await counts;
    expect(first.granted + first.denied).toBe(12);
    expect(second.granted + second.denied).toBe(12);
    expect(first.granted).toBe(5);
    expect(second.granted).toBe(5);
    const granted = first.granted + second.granted;
    const denied = first.denied + second.denied;
    console.info(`SQLite quota counts: process 1 ${first.granted}/12, process 2 ${second.granted}/12, total ${granted} granted and ${denied} denied.`);
    expect({ granted, denied }).toEqual({ granted: 10, denied: 14 });
  } finally {
    for (const child of children) if (child.processHandle.exitCode === null) child.processHandle.kill();
    await Promise.allSettled(children.map((child) => child.done));
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

it("shares the REST quota scope when the same selected credential has a different fallback", async () => {
  const fetchImpl = async () => Response.json({});
  async function scope(fallback?: string) {
    vi.stubEnv("GITHUB_TOKEN", "fixture-primary");
    vi.stubEnv("GH_TOKEN", fallback);
    const managed = await resolveManagedEvidenceProvider({ mode: "github", fetchImpl });
    try {
      return (managed.provider as CachedEvidenceProvider).quotaCoordinator.authScopeHash;
    } finally {
      await managed.close();
    }
  }
  try {
    expect(await scope("fixture-fallback")).toBe(await scope());
  } finally {
    vi.unstubAllEnvs();
  }
});

it("shares quota across gh and REST for the same token and isolates distinct gh tokens", async () => {
  const bin = mkdtempSync(join(tmpdir(), "research-gh-scope-"));
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const fetchImpl = async () => Response.json({});
  async function scope(mode: "gh" | "github") {
    const managed = await resolveManagedEvidenceProvider({ mode, ...(mode === "github" ? { fetchImpl } : {}) });
    try {
      return (managed.provider as CachedEvidenceProvider).quotaCoordinator.authScopeHash;
    } finally {
      await managed.close();
    }
  }
  try {
    vi.stubEnv("PATH", bin);
    vi.stubEnv("GITHUB_TOKEN", "fixture-fallback");
    vi.stubEnv("GH_TOKEN", "fixture-first");
    const first = await scope("gh");
    vi.stubEnv("GH_TOKEN", "fixture-second");
    const second = await scope("gh");
    expect(first).not.toBe(second);

    vi.stubEnv("GITHUB_TOKEN", undefined);
    expect(await scope("github")).toBe(second);
    vi.stubEnv("GH_TOKEN", undefined);
    vi.stubEnv("GITHUB_TOKEN", "fixture-first");
    expect(await scope("gh")).toBe(first);
    expect(await scope("github")).toBe(first);
    vi.stubEnv("GITHUB_TOKEN", undefined);
    const storedAccount = await scope("gh");
    expect(storedAccount).not.toBe(first);
    vi.stubEnv("GH_TOKEN", "");
    vi.stubEnv("GITHUB_TOKEN", "");
    expect(await scope("gh")).toBe(storedAccount);
  } finally {
    vi.unstubAllEnvs();
    rmSync(bin, { recursive: true, force: true });
  }
});

it("uses one quota window when processes open the default cache from different directories", () => {
  const root = process.env.RESEARCH_ORCHESTRATOR_CACHE_DIR!;
  const firstCwd = mkdtempSync(join(root, "cwd-first-"));
  const secondCwd = mkdtempSync(join(root, "cwd-second-"));
  const layers = new URL("../src/surfaces/layers.ts", import.meta.url).href;
  const quotaPort = new URL("../src/core/ports/QuotaCoordinator.ts", import.meta.url).href;
  const script = `
    import { Effect } from "effect";
    import { sqliteLayer } from ${JSON.stringify(layers)};
    import { QuotaCoordinatorPort } from ${JSON.stringify(quotaPort)};
    process.chdir(process.argv[1]);
    const units = Number(process.argv[2]);
    const result = await Effect.runPromise(Effect.gen(function* () {
      const quota = yield* QuotaCoordinatorPort;
      const reservation = yield* quota.reserve("code_search", units);
      const { remaining } = yield* quota.snapshot("code_search");
      return { reserved: Boolean(reservation), remaining };
    }).pipe(Effect.provide(sqliteLayer())));
    process.stdout.write(JSON.stringify(result));
  `;
  const reserve = (cwd: string, units: number) => JSON.parse(execFileSync(process.execPath, [
    "--import", "tsx", "--input-type=module", "--eval", script, cwd, String(units),
  ], { encoding: "utf8", env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "" }, timeout: 10_000 }));

  expect(reserve(firstCwd, 6)).toEqual({ reserved: true, remaining: 4 });
  expect(reserve(secondCwd, 5)).toEqual({ reserved: false, remaining: 4 });
  expect(existsSync(join(root, "store.sqlite"))).toBe(true);
  for (const cwd of [firstCwd, secondCwd]) expect(existsSync(join(cwd, ".research-cache"))).toBe(false);
}, 15_000);
