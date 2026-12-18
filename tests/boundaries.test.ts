import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { checkBoundaries } from "../scripts/check-boundaries.js";
import {
  CacheStorePort,
  CodeIndexPort,
  EvidenceProviderPort,
  QuotaCoordinatorPort,
  RepoExplainerPort,
  RepoMaterializerPort,
} from "../src/core/ports/index.js";

it("keeps the repository within the core and capability import boundaries", () => {
  expect(checkBoundaries()).toEqual([]);
});

it("reports source locations for forbidden imports, re-exports, and type queries", () => {
  const root = mkdtempSync(join(tmpdir(), "research-boundaries-"));
  const write = (path: string, content: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  try {
    write("src/core/wrong.ts", [
      'import type { Provider } from "../adapters/provider.js";',
      'export * from "../surfaces/cli.js";',
      'const database = import("node:sqlite");',
      'type Process = typeof import("node:child_process");',
      'const mcpServer = import("../mcp/server.js");',
      'import { RepoExplainerPort } from "./ports.js";',
    ].join("\n"));
    write("src/core/wrong-esm.mts", 'import { x } from "../adapters/other.js";\n');
    write("src/capability/wrong-cjs.cts", 'import acorn from "acorn";\n');
    write("src/capability/tool.ts", [
      'import { Effect } from "effect";',
      'import { Tool } from "effect/ai";',
      'import { NodeServices } from "@effect/platform-node";',
      'import { run } from "./other.js";',
      'import { core } from "./../core/ports.js";',
      'const external = import("acorn");',
      'import type { Schema } from "external-schema";',
    ].join("\n"));
    expect(checkBoundaries(root)).toEqual([
      'src/capability/tool.ts:5: capability cannot import "./../core/ports.js"',
      'src/capability/tool.ts:6: capability cannot import "acorn"',
      'src/capability/tool.ts:7: capability cannot import "external-schema"',
      'src/capability/wrong-cjs.cts:1: capability cannot import "acorn"',
      'src/core/wrong-esm.mts:1: core cannot import "../adapters/other.js"',
      'src/core/wrong.ts:1: core cannot import "../adapters/provider.js"',
      'src/core/wrong.ts:2: core cannot import "../surfaces/cli.js"',
      'src/core/wrong.ts:3: core cannot import "node:sqlite"',
      'src/core/wrong.ts:4: core cannot import "node:child_process"',
      'src/core/wrong.ts:5: core cannot import "../mcp/server.js"',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("has no live core services until they are supplied", () => {
  expect(Effect.runSync(Effect.all([
    EvidenceProviderPort,
    CacheStorePort,
    QuotaCoordinatorPort,
    RepoExplainerPort,
    CodeIndexPort,
    RepoMaterializerPort,
  ]))).toEqual([null, null, null, null, null, null]);
});
