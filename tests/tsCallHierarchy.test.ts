import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashSourceExcerpt } from "../src/core/citations/verifyCitations.js";
import { DefaultCodeIndex, materializePinnedRepo, tsCallHierarchy } from "../src/adapters/code-intel/index.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "call-hierarchy-test-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(path: string, source: string) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, source);
}

async function repo() {
  await expect(access(join(root, "node_modules"))).rejects.toMatchObject({ code: "ENOENT" });
  return materializePinnedRepo({ repo: "example/graph", localPath: root }, { allowLocalUnpinned: true });
}

describe("TypeScript semantic call hierarchy", () => {
  it("connects incoming and outgoing calls through TS re-exports and JS import aliases without tsconfig", async () => {
    const impl = "export function target() { return 1; }";
    await write("target.ts", impl);
    await write("barrel.ts", 'export { target as published } from "./target.js";');
    await write("runner.js", 'import { published as alias } from "./barrel.js";\nexport function run() {\n  alias();\n  return alias();\n}');
    await write("entry.ts", 'import { run as work } from "./runner.js";\nexport const main = () => work();');
    const graph = await tsCallHierarchy(await repo());
    expect(graph.edges).toEqual([
      expect.objectContaining({
        caller: expect.objectContaining({ path: "entry.ts", name: "main", line: 2 }),
        callee: expect.objectContaining({ path: "runner.js", name: "run" }),
        callSiteLines: [2], resolutionTier: "tier2a_ts_semantic",
      }),
      expect.objectContaining({
        caller: expect.objectContaining({ path: "runner.js", name: "run", line: 2, endLine: 5 }),
        callee: { path: "target.ts", name: "target", line: 1, endLine: 1, contentHash: hashSourceExcerpt(impl) },
        callSiteLines: [3, 4], resolutionTier: "tier2a_ts_semantic",
      }),
    ]);
  });

  it("uses the nearest tsconfig path aliases and keeps AST fallbacks for external and Python calls", async () => {
    await write("tsconfig.json", '{"compilerOptions":{"paths":{"@app/*":["./wrong/*"]}}}');
    await write("packages/core/tsconfig.json", JSON.stringify({
      compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", paths: { "@app/*": ["./src/*"] } },
    }));
    await write("packages/core/src/facts.ts", "export const fact = () => 42;");
    await write("packages/core/src/public.ts", 'export { fact as published } from "./facts.js";');
    await write("packages/core/src/main.ts", [
      'import { published as alias } from "@app/public";',
      'import { perform } from "missing-package";',
      "export function run() { return [alias(), perform()]; }",
    ].join("\n"));
    await write("python/lib.py", "def helper():\n    return 1");
    await write("python/runner.py", "from .lib import helper as run_helper\ndef run():\n    return run_helper()");
    const graph = await Effect.runPromise(new DefaultCodeIndex().callGraph(await repo()));
    expect(graph.edges).toHaveLength(3);
    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({
        caller: expect.objectContaining({ path: "packages/core/src/main.ts", name: "run", line: 3 }),
        callee: expect.objectContaining({ path: "packages/core/src/facts.ts", name: "fact", contentHash: expect.any(String) }),
        callSiteLines: [3], resolutionTier: "tier2a_ts_semantic",
      }),
      expect.objectContaining({
        callee: { path: "missing-package", name: "perform" },
        callSiteLines: [3], resolutionTier: "tier1_ast",
      }),
      expect.objectContaining({
        caller: expect.objectContaining({ path: "python/runner.py", name: "run" }),
        callee: expect.objectContaining({ path: "python/lib.py", name: "helper", endLine: 2 }),
        callSiteLines: [3], resolutionTier: "tier1_ast",
      }),
    ]));
  });

  it("excludes property references without calls and resolves a real member invocation", async () => {
    await write("worker.ts", "export class Worker { execute() { return 1; } }");
    await write("run.ts", [
      'import { Worker } from "./worker.js";',
      "export function inspect(instance: Worker) { return instance.execute; }",
      "export function run(instance: Worker) { return instance.execute(); }",
    ].join("\n"));
    const graph = await tsCallHierarchy(await repo());
    expect(graph.edges).toEqual([expect.objectContaining({
      caller: expect.objectContaining({ name: "run" }),
      callee: expect.objectContaining({ name: "execute", path: "worker.ts" }),
      callSiteLines: [3], resolutionTier: "tier2a_ts_semantic",
    })]);
  });

  it("ignores oversized unrelated JSON files and missing python3 when extracting TS edges", async () => {
    await write("worker.ts", "export function work() { return 1; }");
    await write("app.ts", 'import { work } from "./worker.js";\nexport const run = () => work();');
    await write("package-lock.json", " ".repeat(4 * 1024 * 1024 + 64));
    await write("tools/helper.py", "def helper():\n    return 1\n\ndef caller():\n    return helper()");
    const emptyBin = await mkdtemp(join(tmpdir(), "empty-python-bin-"));
    try {
      vi.stubEnv("PATH", emptyBin);
      const graph = await tsCallHierarchy(await repo());
      expect(graph.edges).toEqual([expect.objectContaining({
        caller: expect.objectContaining({ path: "app.ts", name: "run" }),
        callee: expect.objectContaining({ path: "worker.ts", name: "work" }),
        callSiteLines: [2], resolutionTier: "tier2a_ts_semantic",
      })]);
    } finally {
      vi.unstubAllEnvs();
      await rm(emptyBin, { recursive: true, force: true });
    }
  });
});
