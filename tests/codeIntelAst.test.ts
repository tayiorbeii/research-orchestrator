import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashSourceExcerpt } from "../src/core/citations/verifyCitations.js";
import { RepoMaterializerPort } from "../src/core/ports/CodeIndex.js";
import {
  DefaultCodeIndex,
  indexAstSource,
  makeRepoMaterializerLayer,
  mapRepo,
  materializePinnedRepo,
  tarballArchiveWarnings,
} from "../src/adapters/code-intel/index.js";
import { readCommitFileSnapshot, readRepoFile } from "../src/adapters/code-intel/sourceFiles.js";

let directory: string;
let root: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "code-intel-test-"));
  root = join(directory, "repo");
  await mkdir(root);
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function write(path: string, source: string) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, source);
}

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function commitFixture(): string {
  git("init", "--quiet", "--template=");
  git("add", "--", "main.ts", "symlink.ts");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "-m", "Fixture");
  return git("rev-parse", "HEAD");
}

describe("Tier 1 syntax indexing", () => {
  it("loads the native addon and indexes declarations, imports, aliases and enclosed calls", async () => {
    const tsSource = [
      'import defaultThing, { run as execute } from "./target.js";',
      "export interface Settings { active: boolean }",
      "export type Result = string;",
      "export const start = () => {",
      "  execute();",
      "  defaultThing();",
      "};",
      "class Runner {",
      "  go() { start(); }",
      "}",
      "export { Runner };",
    ].join("\n");
    const indexed = await indexAstSource("src/app.ts", tsSource);
    expect(indexed.symbols).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Settings", kind: "interface", exported: true, line: 2 }),
      expect.objectContaining({ name: "Result", kind: "type", exported: true, line: 3 }),
      expect.objectContaining({ name: "start", kind: "function", exported: true, line: 4, endLine: 7,
        contentHash: hashSourceExcerpt(tsSource.split("\n").slice(3, 7).join("\n")) }),
      expect.objectContaining({ name: "Runner", kind: "class", exported: true, line: 8 }),
      expect.objectContaining({ name: "go", kind: "method", exported: false, line: 9 }),
    ]));
    expect(indexed.imports).toEqual([{
      module: "./target.js", identifiers: ["default", "run"],
      bindings: [{ imported: "default", local: "defaultThing" }, { imported: "run", local: "execute" }],
    }]);
    expect(indexed.callSites).toEqual([
      { callerName: "start", callerLine: 4, calleeText: "execute", line: 5 },
      { callerName: "start", callerLine: 4, calleeText: "defaultThing", line: 6 },
      { callerName: "go", callerLine: 9, calleeText: "start", line: 9 },
    ]);
    expect((await indexAstSource("view.tsx", "export const View = () => <div />;")).symbols[0]?.name).toBe("View");
    expect((await indexAstSource("legacy.js", "function legacy() {}")).symbols[0]?.name).toBe("legacy");
    expect((await indexAstSource("group.ts", "export const first = 1, second = () => first;")).symbols)
      .toEqual([
        expect.objectContaining({ name: "first", kind: "const", exported: true }),
        expect.objectContaining({ name: "second", kind: "function", exported: true }),
      ]);

    const python = await indexAstSource("tools/tasks.py", [
      "from .worker import work as execute",
      "class Task:",
      "    async def run(self):",
      "        await execute()",
      "",
      "def start():",
      "    return Task()",
    ].join("\n"));
    expect(python.symbols).toEqual([
      expect.objectContaining({ name: "Task", kind: "class", line: 2, endLine: 4, exported: true }),
      expect.objectContaining({ name: "run", kind: "method", line: 3, endLine: 4, exported: false }),
      expect.objectContaining({ name: "start", kind: "function", line: 6, endLine: 7, exported: true }),
    ]);
    expect(python.imports[0]).toMatchObject({ module: ".worker", identifiers: ["work"] });
    expect(python.callSites).toContainEqual({ callerName: "run", callerLine: 3, calleeText: "execute", line: 4 });
  });

  it("personalizes the map and budgets compact lines while skipping generated directories", async () => {
    await write("src/app.ts", 'import { deliver as send } from "./delivery.js";\nexport const start = () => send();');
    await write("src/delivery.ts", "export function deliver() { return true; }");
    await write("src/noise.ts", "export const noise = 1;");
    await write("tools/helper.py", "def helper():\n    return 1");
    for (const ignored of ["node_modules", ".git", "dist", "build", "coverage"]) {
      await write(`src/${ignored}/skip.ts`, "export const skip = 0;");
    }
    const repo = await materializePinnedRepo({ repo: "example/map", localPath: root }, { allowLocalUnpinned: true });
    const map = await mapRepo(repo, { focusPaths: ["src/app.ts"], queryTerms: ["deliver"] });
    expect(map).toMatchObject({ repo: "example/map", sha: "unpinned", truncated: false });
    expect(map.files.slice(0, 2).map(({ path }) => path).sort()).toEqual(["src/app.ts", "src/delivery.ts"]);
    expect(map.files.map(({ path }) => path)).toHaveLength(4);
    expect(map.files.find(({ path }) => path === "tools/helper.py")?.symbols[0]?.name).toBe("helper");
    const oneLine = await mapRepo(repo, { focusPaths: ["src/app.ts"], maxLines: 1 });
    expect(oneLine).toMatchObject({ truncated: true, lines: [expect.stringContaining("start")] });
    const tiny = await mapRepo(repo, { maxTokens: 1 });
    expect(tiny).toMatchObject({ truncated: true, lines: [], files: [], rendered: "" });
  });
});

describe("pinned Git materialization", () => {
  it("validates local HEAD and cites the committed bytes after a dirty edit", async () => {
    await write("main.ts", "export const original = true;\n");
    await symlink("main.ts", join(root, "symlink.ts"));
    const sha = commitFixture();
    await expect(materializePinnedRepo({ repo: root, ref: "b".repeat(40) })).rejects.toThrow("HEAD");
    const repo = await materializePinnedRepo({ repo: "example/source", localPath: root, ref: sha.toUpperCase() });
    expect(repo.revision).toBe(sha);
    await write("main.ts", "export const changed = true;\n");
    await write("untracked.ts", "export const neverCommitted = true;");
    const code = new DefaultCodeIndex();
    const anchor = { id: "src", provider: "local", repo: repo.repo, ref: sha, path: "main.ts", startLine: 1,
      endLine: 1, matchText: "original", role: "implementation", proofLevel: "candidate" } as const;
    await expect(Effect.runPromise(code.checkCitation(repo, { anchor }))).resolves.toEqual({ verified: true });
    for (const changed of [
      { ...anchor, matchText: "changed" },
      { ...anchor, path: "untracked.ts", matchText: "neverCommitted" },
      { ...anchor, path: "symlink.ts" },
      { ...anchor, path: "../main.ts" },
    ]) await expect(Effect.runPromise(code.checkCitation(repo, { anchor: changed }))).resolves.toMatchObject({ verified: false });
    const map = await Effect.runPromise(code.mapRepo(repo));
    expect(map.files.flatMap(({ symbols }) => symbols.map(({ name }) => name))).toEqual(["original"]);
    await repo.cleanup();
    await expect(access(root)).resolves.toBeUndefined();
  });

  it("fetches the requested commit into a detached, scope-owned checkout", async () => {
    await write("main.ts", "export const entry = true;\n");
    await symlink("main.ts", join(root, "symlink.ts"));
    const sha = commitFixture();
    const repo = { repo: pathToFileURL(root).href, ref: sha };
    const cacheDir = join(directory, "cache");
    await expect(materializePinnedRepo({ ...repo, ref: "main" }, { cacheDir })).rejects.toThrow("40-character");
    const path = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const materializer = yield* RepoMaterializerPort;
      const checkout = yield* materializer!.materialize(repo);
      expect(checkout.revision).toBe(sha);
      expect(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: checkout.localPath, encoding: "utf8",
      }).trim()).toBe("HEAD");
      return checkout.localPath;
    })).pipe(Effect.provide(makeRepoMaterializerLayer({ cacheDir }))));
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(tarballArchiveWarnings().join(" ")).toMatch(/submodule.*Git LFS/);
  });

  it("rejects non-commit Git objects such as tree OIDs in commit snapshot readers", async () => {
    await write("main.ts", "export const entry = true;\n");
    await symlink("main.ts", join(root, "symlink.ts"));
    const commitSha = commitFixture();
    const treeSha = execFileSync("git", ["rev-parse", `${commitSha}^{tree}`], { cwd: root, encoding: "utf8" }).trim();
    const treePinned = { repo: "example/tree", localPath: root, revision: treeSha, cleanup: async () => undefined };
    await expect(readCommitFileSnapshot(treePinned, "main.ts")).rejects.toThrow("Git commit object");
    await expect(readRepoFile(treePinned, "main.ts")).rejects.toThrow("Git commit object");
  });
});
