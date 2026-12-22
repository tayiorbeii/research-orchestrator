import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolveManagedEvidenceProvider } from "../src/surfaces/layers.js";
import { HybridRepoExplainer } from "../src/adapters/HybridRepoExplainer.js";
import { normalizeFeatureSpec } from "../src/core/normalizeFeatureSpec.js";
import type { EvidenceProvider, RepoExplainer } from "../src/core/ports/EvidenceProvider.js";
import type { EvidenceAnchor } from "../src/schemas/index.js";
import type { ResearchBrief } from "../src/schemas/researchBrief.js";

const cli = resolve("dist/cli.js");
const sha = "a".repeat(40);
const repo = "example/repository";
const manifest = '{\n  "dependencies": { "example-library": "1.2.3" }\n}\n';
const dirs: string[] = [];

beforeAll(async () => {
  if (await access(cli).then(() => true, () => false)) return;
  await promisify(execFile)(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"]);
}, 120_000);

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(searchScenario: "default" | "mixed" = "default") {
  const cwd = await mkdtemp(join(tmpdir(), "research-unified-"));
  const cacheDir = await mkdtemp(join(process.env.RESEARCH_ORCHESTRATOR_CACHE_DIR!, "unified-"));
  dirs.push(cwd);
  const bin = join(cwd, "bin");
  const log = join(cwd, "gh-requests.log");
  await mkdir(bin);
  await writeFile(join(bin, "gh"), `#!/usr/bin/env node
const { createHash } = require("node:crypto");
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const endpoint = args[4]?.startsWith("/") ? args[4].slice(1) : args[4];
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args[0] === "api" ? endpoint : args.join(" ")) + "\\n");
if (args[0] === "auth") process.exit(0);
if (args[0] !== "api") process.exit(1);

const sha = ${JSON.stringify(sha)};
const repo = ${JSON.stringify(repo)};
const source = ${JSON.stringify(manifest)};
const metadata = { full_name: repo, name: "repository", owner: { login: "example" }, default_branch: "main", private: false };
const issueItem = {
  repository_url: "https://api.github.com/repos/" + repo,
  number: 12,
  title: "Track example issue",
  body: "Issue details",
  state: "open",
  html_url: "https://github.com/" + repo + "/issues/12",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
};
let payload;
let type = "application/json";
let status = 200;

if (endpoint.startsWith("search/code")) {
  const query = args.find((arg) => arg.startsWith("q=")) ?? "";
  if (${JSON.stringify(searchScenario)} === "mixed") {
    if (query.includes("absent-library")) payload = { total_count: 0, incomplete_results: true, items: [] };
    else payload = { total_count: 2, incomplete_results: false, items: [
      { repository: metadata, path: "package.json" },
      { repository: { full_name: "other/unconfirmed" }, path: "package.json" },
    ] };
  } else payload = { total_count: 1, incomplete_results: false, items: [{ repository: metadata, path: "package.json" }] };
}
else if (endpoint.startsWith("search/repositories")) payload = { total_count: 1, items: [metadata] };
else if (endpoint.startsWith("search/issues")) payload = { total_count: 1, items: [{ ...issueItem, repository: { private: false } }] };
else if (endpoint === "repos/" + repo + "/issues/12") payload = issueItem;
else if (endpoint === "repos/" + repo) payload = metadata;
else if (endpoint === "repos/example/restricted") payload = { ...metadata, full_name: "example/restricted", name: "restricted", private: true };
else if (endpoint === "repos/" + repo + "/commits/main" || endpoint === "repos/example/restricted/commits/main") { payload = sha; type = "text/plain"; }
else if (endpoint.startsWith("repos/" + repo + "/git/trees/" + sha) || endpoint.startsWith("repos/example/restricted/git/trees/" + sha)) {
  payload = { tree: [{ path: "package.json", type: "blob", sha }], truncated: false };
} else if (endpoint === "repos/" + repo + "/contents/package.json?ref=" + sha) {
  const bytes = Buffer.from(source, "utf8");
  const blobSha = createHash("sha1").update("blob " + bytes.length + "\\0").update(bytes).digest("hex");
  payload = { type: "file", sha: blobSha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") };
} else if (endpoint === "repos/example/restricted/contents/package.json?ref=" + sha) {
  const restrictedSource = '{\\n  "dependencies": { "example-library": "1.2.3" },\\n  "scripts": { "check": "echo ok && node ./scripts/internal-helper.mjs" }\\n}\\n';
  const bytes = Buffer.from(restrictedSource, "utf8");
  const blobSha = createHash("sha1").update("blob " + bytes.length + "\\0").update(bytes).digest("hex");
  payload = { type: "file", sha: blobSha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") };
} else if (endpoint === "repos/example/restricted/contents/scripts/internal-helper.mjs?ref=" + sha) {
  const helper = "export const restrictedHelper = true;\\n";
  const bytes = Buffer.from(helper, "utf8");
  const blobSha = createHash("sha1").update("blob " + bytes.length + "\\0").update(bytes).digest("hex");
  payload = { type: "file", sha: blobSha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") };
}
else if (endpoint === "graphql") {
  payload = { data: { repository: { pullRequest: {
    number: 7, title: "Add a dependency", url: "https://github.com/example/repository/pull/7", body: "Example change", state: "OPEN", changedFiles: 1,
    baseRefName: "main", headRefName: "example-change", baseRefOid: sha, headRefOid: "b".repeat(40),
    files: { totalCount: 1, nodes: [{ path: "package.json", changeType: "MODIFIED", additions: 1, deletions: 0 }], pageInfo: { hasNextPage: false } },
  } } } };
}
else { status = 404; payload = { message: "Unknown fixture endpoint" }; }
process.stdout.write("HTTP/2 " + status + "\\r\\nContent-Type: " + type + "\\r\\n\\r\\n" + (type === "application/json" ? JSON.stringify(payload) : payload));
`, { mode: 0o755 });
  const env = {
    ...process.env,
    RESEARCH_ORCHESTRATOR_CACHE_DIR: cacheDir,
    PATH: `${dirname(process.execPath)}:${bin}:${process.env.PATH ?? ""}`,
    GITHUB_TOKEN: "",
    GH_TOKEN: "",
  };
  return { cwd, env, log };
}

async function invoke(work: Awaited<ReturnType<typeof fixture>>, args: string[], input?: unknown) {
  const child = spawn(process.execPath, [cli, ...args], { cwd: work.cwd, env: work.env });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (data: string) => { stdout += data; });
  child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr += data; });
  child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

type RpcReply = {
  jsonrpc: "2.0";
  id?: number;
  result?: {
    serverInfo?: { name: string };
    tools?: Array<{ name: string; inputSchema: { type: string; additionalProperties: boolean } }>;
    content?: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
};

describe("unified surfaces", () => {
  it("serves strictly closed tool schemas and real requests over clean stdio", async () => {
    const work = await fixture();
    const child = spawn(process.execPath, [cli, "mcp"], { cwd: work.cwd, env: work.env });
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    const responses = lines[Symbol.asyncIterator]();
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr += data; });
    const frames: RpcReply[] = [];
    const send = (method: string, params?: object, id?: number) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
    };
    const receive = async (id: number) => {
      for (;;) {
        const { value, done } = await responses.next();
        if (done) throw new Error(`MCP exited before response ${id}: ${stderr}`);
        const frame = JSON.parse(value) as RpcReply;
        expect(frame.jsonrpc).toBe("2.0");
        frames.push(frame);
        if (frame.id === id) return frame;
      }
    };

    try {
      send("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "integration-test", version: "1.0.0" } }, 1);
      expect((await receive(1)).result?.serverInfo?.name).toBe("research-orchestrator");
      send("notifications/initialized");
      send("tools/list", {}, 2);
      const tools = (await receive(2)).result?.tools ?? [];
      expect(tools.map(({ name }) => name)).toEqual(expect.arrayContaining([
        "research.planResearch", "research.findImplementations", "research.scoreRepos", "research.explainRepoPattern",
        "research.writePlanArtifact", "research.plan", "research.find", "research.artifacts",
        "gh.searchCode", "gh.searchRepos", "gh.getFile", "gh.getTree", "gh.getPr", "gh.searchIssues", "gh.getIssue",
        "repo.explain", "repo.map", "repo.callGraph", "cache.clear", "system.doctor", "system.eval", "system.schema",
      ]));
      expect(tools).toHaveLength(22);
      for (const tool of tools) expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });

      send("tools/call", { name: "research.plan", arguments: { goal: "Find examples of a package declaration." } }, 3);
      const plan = await receive(3);
      expect(plan.result?.isError).not.toBe(true);
      expect(JSON.parse(plan.result?.content?.[0]?.text ?? "{}")).toMatchObject({ researchPerformed: false });

      send("tools/call", { name: "gh.getFile", arguments: { repo, path: "package.json", unexpected: true } }, 4);
      expect((await receive(4)).error).toMatchObject({ code: -32602, message: expect.stringContaining("unexpected") });

      send("tools/call", { name: "research.planResearch", arguments: { goal: 123 } }, 5);
      expect((await receive(5)).error).toMatchObject({ code: -32602, message: expect.stringContaining("Expected string") });
      send("tools/call", { name: "research.planResearch", arguments: { goal: "Find examples of a package declaration." } }, 6);
      const legacy = await receive(6);
      expect(JSON.parse(legacy.result?.content?.[0]?.text ?? "{}")).toMatchObject({ researchPerformed: false });

      send("tools/call", { name: "gh.getFile", arguments: { repo, path: "package.json", ref: sha } }, 7);
      expect(JSON.parse((await receive(7)).result?.content?.[0]?.text ?? "{}")).toMatchObject({ resolvedRevision: sha, content: manifest });
      send("tools/call", { name: "gh.getIssue", arguments: { repo, number: 12 } }, 8);
      expect(JSON.parse((await receive(8)).result?.content?.[0]?.text ?? "{}")).toMatchObject({ repo, number: 12, title: "Track example issue" });
      send("tools/call", { name: "gh.searchIssues", arguments: { query: "Track", unexpected: true } }, 9);
      expect((await receive(9)).error).toMatchObject({ code: -32602, message: expect.stringContaining("unexpected") });
      const findArgs = { goal: "Find examples of a package declaration.", mode: "github", slug: "example-lookup", budgetOverrides: { queryUnits: 0 } };
      for (const [id, name] of [[10, "research.find"], [11, "research.findImplementations"]] as const) {
        expect(tools.find((tool) => tool.name === name)?.inputSchema).toHaveProperty("properties.slug");
        send("tools/call", { name, arguments: findArgs }, id);
        const reply = await receive(id);
        expect(reply.error).toBeUndefined();
        expect(reply.result?.isError).not.toBe(true);
        expect(JSON.parse(reply.result?.content?.[0]?.text ?? "{}")).toMatchObject({ mode: "github", runId: expect.stringMatching(/^run_example-lookup_/) });
      }
      child.stdin.end();
      for (;;) {
        const { done, value } = await responses.next();
        if (done) break;
        expect(JSON.parse(value)).toMatchObject({ jsonrpc: "2.0" });
      }
      expect(await closed).toEqual([0, null]);
      expect(stderr).toContain("MCP server listening on stdio");
      expect(stderr.split("\n").filter((line) => line.startsWith("[research-orchestrator] quota:")))
        .toEqual(Array(2).fill("[research-orchestrator] quota: code_search 10/10 remaining"));
      expect(frames.filter(({ id }) => id !== undefined)).toHaveLength(11);
    } finally {
      child.kill();
    }
  }, 30_000);

  it("reuses a public pinned blob across separate GitHub find and resume processes", async () => {
    const work = await fixture();
    const brief: ResearchBrief = {
      id: "example-dependency", revision: 1, goal: "Find a repository declaring example-library.",
      questions: [{
        id: "q1", statement: "Does the repository declare example-library?", required: true,
        intentHints: ["library_usage"], answerScope: "one example",
        obligations: [{ facts: [{ kind: "dependency", packageName: "example-library", file: "package.json" }], combine: "all", scope: "same_repository" }],
      }],
      mechanisms: [],
      vocabulary: [{ id: "v1", text: "example-library", questionIds: ["q1"], kind: "package", origin: "user_supplied", status: "observed", sourceRefs: ["operator-request"] }],
      seeds: [{ repo, origin: "user_supplied", paths: ["package.json"] }],
      allowedSourceKinds: ["repository_file"],
      readiness: { status: "ready" }, lookupOutcomes: [],
      budgets: {
        maxQuestions: 2, queryUnits: 0, reconnaissanceReads: 0, fileReads: 8,
        fileReadsPerRepo: 6, refinementRounds: 0, refinementProbes: 0, deadlineMs: 60_000,
      },
    };
    await writeFile(join(work.cwd, "brief.json"), JSON.stringify(brief));
    const args = ["find", "--brief", "brief.json", "--budget", "queryUnits=0,refinementRounds=0"];
    const first = await invoke(work, [...args, "--mode", "github", "--out", "first"]);
    expect(first.code, first.stderr + first.stdout + await readFile(work.log, "utf8")).toBe(0);
    expect(first.stderr).toContain("[research-orchestrator] quota: code_search 10/10 remaining\n");
    const evidence = JSON.parse(await readFile(join(work.cwd, "first", "evidence.json"), "utf8"));
    expect(evidence).toMatchObject({ status: "complete", probeOutcomes: [], observations: [{ readOrigin: "direct_seed" }] });
    expect(await readFile(join(work.cwd, "first", "research.md"), "utf8")).toContain("direct seed: 1, search lead: 0");
    const id = first.stdout.match(/Research run (\S+)/)?.[1];
    expect(id).toBeTruthy();
    const db = join(work.env.RESEARCH_ORCHESTRATOR_CACHE_DIR, "store.sqlite");
    await access(db);
    const reads = async () => (await readFile(work.log, "utf8")).split("\n").filter((line) => line.includes("/contents/package.json?ref=" + sha));
    expect(await reads()).toHaveLength(1);

    const resumed = await invoke(work, [...args, "--mode", "github", "--resume", id!, "--slug", "follow-up", "--out", "second"]);
    expect(resumed.code, resumed.stderr + resumed.stdout).toBe(0);
    expect(resumed.stdout).toContain("status: complete");
    expect(await reads()).toHaveLength(1);
    const childId = resumed.stdout.match(/Research run (\S+)/)?.[1];
    expect(childId).toMatch(/^run_follow-up_\d+_[a-f0-9]{8}$/);
    const saved = JSON.parse(await readFile(join(work.env.RESEARCH_ORCHESTRATOR_CACHE_DIR, "runs", childId + ".json"), "utf8"));
    expect(saved).toMatchObject({ parentRunId: id, providerName: "github", outcome: { status: "complete" } });
    expect(saved.observations).toEqual(expect.arrayContaining([expect.objectContaining({ resolvedRevision: sha, path: "package.json" })]));

    const alias = await invoke(work, [...args, "--mode", "gh", "--resume", id!, "--out", "gh-resume"]);
    expect(alias.code, alias.stderr + alias.stdout).toBe(0);
    await expect(access(join(work.cwd, ".research-cache"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await reads()).toHaveLength(1);

    const bypassed = await invoke(work, [...args, "--mode", "github", "--no-cache", "--resume", id!, "--out", "uncached"]);
    expect(bypassed.code, bypassed.stderr + bypassed.stdout).toBe(0);
    expect(await reads()).toHaveLength(2);
  }, 30_000);

  it("projects GitHub, repository, cache, and schema commands across flags and JSON input", async () => {
    // This integration test launches each CLI command in its own Node process.
    const work = await fixture();
    const read = async (args: string[], input?: unknown) => {
      const result = await invoke(work, args, input);
      expect(result.code, args.join(" ") + "\n" + result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const source = join(work.cwd, "source");
    await mkdir(source);
    await writeFile(join(source, "index.ts"), "function callee() { return 1; }\nexport function caller() { return callee(); }\n");

    expect(await read(["schema", "--view", "summary"])).toMatchObject({ capabilities: expect.arrayContaining([expect.objectContaining({ name: "gh.getFile" })]) });
    expect(await read(["schema", "--input", "-"], { view: "full" })).toMatchObject({
      capabilities: expect.arrayContaining([expect.objectContaining({ name: "repo.callGraph", input: expect.objectContaining({ additionalProperties: false }) })]),
    });
    expect(await read(["gh", "search-code", "--query", "library", "--limit", "1"])).toMatchObject({ results: [{ repo, path: "package.json" }] });
    expect(await read(["gh", "search-repos", "--query", "example", "--max-results", "1"])).toMatchObject({ results: [{ repo }] });
    expect(await read(["gh", "file", "--input", "-"], { repo, path: "package.json", ref: sha })).toMatchObject({ content: manifest, resolvedRevision: sha });
    expect(await read(["gh", "file", "--repo", repo, "--path", "package.json", "--ref", sha, "--start-line", "2", "--end-line", "2", "--view", "slice"]))
      .toMatchObject({ startLine: 2, content: '  "dependencies": { "example-library": "1.2.3" }' });
    expect(await read(["gh", "tree", "--repo", repo, "--ref", sha])).toMatchObject({ paths: ["package.json"], sha });
    expect(await read(["gh", "pr", "--repo", repo, "--number", "7"])).toMatchObject({ number: 7, files: [{ path: "package.json" }] });
    expect(await read(["gh", "search-issues", "--query", "Track", "--repo", repo, "--max-results", "5"]))
      .toMatchObject({ results: [{ repo, number: 12, title: "Track example issue" }] });
    expect(await read(["gh", "issue", "--repo", repo, "--number", "12"]))
      .toMatchObject({ repo, number: 12, title: "Track example issue" });
    expect(await read(["gh", "issue", "--input", "-"], { repo, number: 12 }))
      .toMatchObject({ repo, number: 12, state: "open" });
    expect(await read(["repo", "map", "--path", source, "--focus-paths", '["index.ts"]', "--query-terms", '["callee"]', "--max-lines", "5"]))
      .toMatchObject({
        files: expect.arrayContaining([expect.objectContaining({ path: "index.ts" })]),
        lines: expect.any(Array),
      });
    expect(await read(["repo", "map", "--input", "-"], { path: source, maxTokens: 500 }))
      .toMatchObject({ files: expect.arrayContaining([expect.objectContaining({ path: "index.ts" })]) });
    const badMap = await invoke(work, ["repo", "map", "--repo", repo, "--ref", "main"]);
    expect(badMap.code).toBe(1);
    expect(await read(["repo", "call-graph", "--path", source])).toMatchObject({
      edges: expect.arrayContaining([expect.objectContaining({ caller: expect.objectContaining({ path: "index.ts", name: "caller" }), callee: expect.objectContaining({ path: "index.ts", name: "callee" }) })]),
    });
    const privateRepo = await invoke(work, ["repo", "explain", "--repo", "example/restricted", "--question", "Where is the entry point?"]);
    expect(privateRepo.code).toBe(1);
    expect(privateRepo.stderr).toContain("access_denied");

    const badExplain = await invoke(work, ["repo", "explain", "--input", "-"], {
      repo,
      question: "Where is the entry point?",
      allowPrivate: true,
    });
    expect(badExplain.code).toBe(1);
    expect(badExplain.stderr).toContain("allowPrivate");

    await writeFile(join(work.cwd, "clear.json"), JSON.stringify({ includeQuota: true }));
    expect(await read(["cache", "clear", "--cache-dir", "custom-cache", "--input", "clear.json"])).toMatchObject({ cleared: true, includeQuota: true });
    await access(join(work.cwd, "custom-cache", "store.sqlite"));
    const invalid = await invoke(work, ["schema", "--input", "-"], { unexpected: true });
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain("unexpected");
  }, 90_000);

  it("uses injected REST fetch and retains pinned public hits across managed providers", async () => {
    const { cwd } = await fixture();
    const cacheDir = join(cwd, "rest-cache");
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (request) => {
      const url = String(request);
      requests.push(url);
      if (url.endsWith(`/repos/${repo}`)) {
        return Response.json({ full_name: repo, owner: { login: "example" }, name: "repository", private: false });
      }
      const blobSha = createHash("sha1").update(`blob ${Buffer.byteLength(manifest)}\0`).update(Buffer.from(manifest)).digest("hex");
      return Response.json({ path: "package.json", sha: blobSha, encoding: "base64", content: Buffer.from(manifest).toString("base64") });
    };
    const input = { repo, path: "package.json", ref: sha };
    for (let invocation = 0; invocation < 2; invocation += 1) {
      const { provider, close } = await resolveManagedEvidenceProvider({ mode: "github", cacheDir, fetchImpl });
      try {
        await provider.getRepoMetadata({ repo });
        expect(await provider.getFile(input)).toMatchObject({ resolvedRevision: sha, content: manifest });
      } finally {
        await close();
      }
    }
    expect(requests.filter((url) => url.includes("/contents/"))).toHaveLength(1);
  });

  it("verifies exact pinned quotes independently of enrichment prose", async () => {
    const path = "src/example.ts";
    const quotation = 'export const exampleMode = "enabled";';
    const evidence: EvidenceAnchor = {
      id: "source-quote", provider: "github", repo, path, role: "behavior_proof",
      proofLevel: "partial", ref: sha, startLine: 1, endLine: 1, matchText: quotation,
    };
    const imports: EvidenceAnchor[] = [
      evidence,
      { ...evidence, id: "wrong-text", matchText: "another statement", proofLevel: "proved", supportMethod: "exact_source_quotation" },
      { ...evidence, id: "mutable-ref", ref: "main" },
      { ...evidence, id: "unquoted", matchText: undefined },
    ];
    const provider = {
      name: "github",
      getFile: async (input) => ({
        ...input, provider: "github", resolvedRevision: sha, readStatus: "complete", content: quotation + "\n",
      }),
    } as EvidenceProvider;
    const explainer: RepoExplainer = {
      canExplain: async () => ({ provider: "deepwiki", available: true }),
      explain: async () => ({
        provider: "deepwiki", repo, warnings: [], anchors: imports,
        answers: [{ question: "What is enabled?", answer: "The setting is said to enable an unrelated feature.", confidence: 1, verified: true, evidence: imports }],
      }),
    };
    const feature = normalizeFeatureSpec("Research the exampleMode configuration", {
      goalKind: "research", proofRequirements: [{ key: "behavior_proof", description: "Inspect exampleMode", signals: ["exampleMode"], required: true }],
    });
    const result = await new HybridRepoExplainer({
      provider, explainer,
      resolveCandidate: async () => ({ owner: "example", name: "repository", repo, matchedPaths: [path], discoveredBy: [], candidateSignals: [] }),
    }).explain({ repo: { repo, ref: sha }, feature, questions: ["What is enabled?"] });
    const answer = result.answers[0]!;
    expect(answer.verified).toBe(false);
    expect(answer.confidence).toBeUndefined();
    expect("confidence" in answer).toBe(false);
    expect(answer.evidence[0]).toMatchObject({ verified: true, proofLevel: "proved", supportMethod: "exact_source_quotation", role: "deepwiki_citation" });
    for (const rejected of answer.evidence.slice(1)) {
      expect(rejected).toMatchObject({ verified: false, proofLevel: "partial", supportMethod: undefined });
    }
    expect(result.anchors).toEqual(expect.arrayContaining([expect.objectContaining({ id: "source-quote", verified: true })]));
  });

  it("refuses saving private live runs to FileResearchCache and enforces --no-cache and strict CLI flags", async () => {
    const work = await fixture();
    const privateBrief: ResearchBrief = {
      id: "private-dependency", revision: 1, goal: "Inspect private repository dependency.",
      questions: [{
        id: "q1", statement: "Does example/restricted declare example-library?", required: true,
        intentHints: ["library_usage"], answerScope: "one example",
        obligations: [{ facts: [{ kind: "dependency", packageName: "example-library", file: "package.json" }], combine: "all", scope: "same_repository" }],
      }],
      mechanisms: [],
      vocabulary: [{ id: "v1", text: "example-library", questionIds: ["q1"], kind: "package", origin: "user_supplied", status: "observed", sourceRefs: ["operator-request"] }],
      seeds: [{ repo: "example/restricted", origin: "user_supplied", paths: ["package.json"] }],
      allowedSourceKinds: ["repository_file"],
      readiness: { status: "ready" }, lookupOutcomes: [],
      budgets: {
        maxQuestions: 2, queryUnits: 0, reconnaissanceReads: 0, fileReads: 6,
        fileReadsPerRepo: 4, refinementRounds: 0, refinementProbes: 0, deadlineMs: 60_000,
      },
    };
    await writeFile(join(work.cwd, "private-brief.json"), JSON.stringify(privateBrief));
    const privRun = await invoke(work, ["find", "--brief", "private-brief.json", "--mode", "github", "--out", "private-out", "--budget", "queryUnits=0,refinementRounds=0"]);
    expect(privRun.code, privRun.stderr + privRun.stdout).toBe(2);
    expect(privRun.stdout).toContain("status: inconclusive");
    expect(privRun.stdout).toContain("Run was not cached locally because repository visibility could not be confirmed as public.");
    await expect(access(join(work.env.RESEARCH_ORCHESTRATOR_CACHE_DIR, "store.sqlite"))).resolves.toBeUndefined();
    await expect(access(join(work.env.RESEARCH_ORCHESTRATOR_CACHE_DIR, "runs"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(work.env.RESEARCH_ORCHESTRATOR_CACHE_DIR, "features"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(work.cwd, ".research-cache"))).rejects.toMatchObject({ code: "ENOENT" });
    const privEvidenceRaw = await readFile(join(work.cwd, "private-out", "evidence.json"), "utf8");
    const privEvidence = JSON.parse(privEvidenceRaw) as {
      observations: Array<{ excerpt?: string; redacted?: boolean }>;
      assessments: Array<{ limitations: string[] }>;
    };
    expect(privEvidence).toMatchObject({ observations: [], assessments: [], status: "inconclusive" });
    for (const artifact of ["evidence.json", "research.md", "plan.md", "implementation-checklist.md"]) {
      const text = await readFile(join(work.cwd, "private-out", artifact), "utf8");
      expect(text, artifact).not.toContain("1.2.3");
      expect(text, artifact).not.toContain('"dependencies"');
      expect(text, artifact).not.toContain("node ./scripts/internal-helper.mjs");
    }
    expect(privEvidenceRaw).toContain("items withheld: repository not confirmed public.");
    expect(privEvidenceRaw).not.toContain("example/restricted");
    expect(await readFile(join(work.cwd, "private-out", "research.md"), "utf8")).not.toContain("node ./scripts/internal-helper.mjs");

    // Mode-omitted default `find` also protects private repository content from all written artifacts.
    const defaultPrivRun = await invoke(work, ["find", "--brief", "private-brief.json", "--out", "private-default-out", "--budget", "queryUnits=0,refinementRounds=0"]);
    expect(defaultPrivRun.code, defaultPrivRun.stderr + defaultPrivRun.stdout).toBe(2);
    for (const artifact of ["evidence.json", "research.md", "plan.md", "implementation-checklist.md"]) {
      const text = await readFile(join(work.cwd, "private-default-out", artifact), "utf8");
      expect(text, artifact).not.toContain("1.2.3");
    }

    // --no-cache also skips the configured cache on public find --input.
    const uncached = await invoke(work, ["find", "--no-cache", "--cache-dir", "no-cache-dir", "--input", "-"], {
      brief: { ...privateBrief, id: "public-uncached", seeds: [{ repo, origin: "user_supplied", paths: ["package.json"] }] },
      mode: "github",
    });
    expect(uncached.code, uncached.stderr + uncached.stdout).toBe(0);
    expect(uncached.stderr).not.toContain("[research-orchestrator] quota:");
    await expect(access(join(work.cwd, "no-cache-dir"))).rejects.toMatchObject({ code: "ENOENT" });

    // Strict CLI flag rejections
    for (const badArgs of [
      ["eval", "--unrecognized"],
      ["eval", "--out"],
      ["artifacts", "--run-id", "abc", "--out"],
      ["doctor", "--unrecognized"],
      ["find", "--goal", "x", "--out", "y", "--no-cache=true"],
    ]) {
      const bad = await invoke(work, badArgs);
      expect(bad.code, badArgs.join(" ")).toBe(1);
    }
  }, 30_000);

  it("aborts in-flight DeepWiki requests and closes the session on stdio notifications/cancelled", async () => {
    const work = await fixture();
    let resolveAskStarted!: () => void;
    const askStarted = new Promise<void>((resolve) => { resolveAskStarted = resolve; });
    let resolveAskClosed!: () => void;
    const askClosed = new Promise<void>((resolve) => { resolveAskClosed = resolve; });
    let resolveDeleted!: () => void;
    const sessionDeleted = new Promise<void>((resolve) => { resolveDeleted = resolve; });
    const deletedSessions: Array<string | string[] | undefined> = [];

    const mockDeepWiki = createServer(async (incoming, response) => {
      let raw = "";
      incoming.on("data", (chunk: Buffer | string) => { raw += chunk.toString(); });
      await once(incoming, "end");
      const body = raw ? JSON.parse(raw) as { id?: number; method?: string; params?: { name?: string } } : undefined;
      if (incoming.method === "DELETE") {
        deletedSessions.push(incoming.headers["mcp-session-id"]);
        response.writeHead(200).end();
        resolveDeleted();
        return;
      }
      if (body?.method === "initialize") {
        response.setHeader("Mcp-Session-Id", "dw-cancel-session");
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-03-26" },
        }));
        return;
      }
      if (body?.method === "notifications/initialized") {
        response.writeHead(202).end();
        return;
      }
      if (body?.method === "tools/call") {
        const name = body.params?.name;
        if (name === "read_wiki_structure" || name === "read_wiki_contents") {
          response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "Overview" }] },
          }));
          return;
        }
        if (name === "ask_question") {
          response.on("close", () => resolveAskClosed());
          resolveAskStarted();
          return;
        }
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((done) => mockDeepWiki.listen(0, "127.0.0.1", done));
    const endpoint = `http://127.0.0.1:${(mockDeepWiki.address() as AddressInfo).port}/mcp`;

    const mcpEntry = pathToFileURL(resolve("dist/surfaces/mcp.js")).href;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { startServer } from ${JSON.stringify(mcpEntry)}; await startServer({ deepwikiEndpoint: ${JSON.stringify(endpoint)} });`,
      ],
      { cwd: work.cwd, env: work.env },
    );
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    const responses = lines[Symbol.asyncIterator]();
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr += data; });
    const frames: RpcReply[] = [];
    const send = (method: string, params?: object, id?: number) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
    };
    const receive = async (id: number) => {
      for (;;) {
        const { value, done } = await responses.next();
        if (done) throw new Error(`MCP exited before response ${id}: ${stderr}`);
        const frame = JSON.parse(value) as RpcReply;
        frames.push(frame);
        if (frame.id === id) return frame;
      }
    };

    try {
      send("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "cancel-test", version: "1.0.0" } }, 1);
      expect((await receive(1)).result?.serverInfo?.name).toBe("research-orchestrator");
      send("notifications/initialized");

      send("tools/call", { name: "repo.explain", arguments: { repo, question: "Explain cancellation" } }, 2);
      await askStarted;

      const cancelStartedAt = Date.now();
      send("notifications/cancelled", { requestId: 2, reason: "test cancelled" });
      await Promise.all([askClosed, sessionDeleted]);
      expect(Date.now() - cancelStartedAt).toBeLessThan(5_000);
      expect(deletedSessions).toEqual(["dw-cancel-session"]);

      send("tools/list", {}, 3);
      expect((await receive(3)).result?.tools?.length).toBeGreaterThan(0);
      expect(frames.some((frame) => frame.id === 2)).toBe(false);

      child.stdin.end();
      expect(await closed).toEqual([0, null]);
    } finally {
      child.kill();
      await new Promise<void>((done) => {
        mockDeepWiki.close(() => done());
        mockDeepWiki.closeAllConnections();
      });
    }
  }, 30_000);
});

it.each(["partial", "inconclusive"] as const)("renders the %s CLI receipt with bounded search metadata", async (status) => {
  const work = await fixture("mixed");
  const packages = status === "partial" ? ["example-library", "absent-library"] : ["absent-library"];
  const brief: ResearchBrief = {
    id: "discovery-receipts", revision: 1, goal: "Find package declarations",
    questions: packages.map((packageName, index) => ({
      id: `q${index}`, statement: `Find ${packageName}`, required: true, intentHints: ["library_usage"],
      answerScope: "One example", obligations: [{ combine: "all", scope: "same_repository",
        facts: [{ kind: "dependency", packageName, file: "package.json" }] }],
    })),
    mechanisms: [], vocabulary: packages.map((name, index) => ({
      id: `v${index}`, text: name, questionIds: [`q${index}`], kind: "package", origin: "user_supplied", status: "proposed",
    })),
    seeds: [], allowedSourceKinds: ["repository_file"], readiness: { status: "ready" }, lookupOutcomes: [],
    budgets: { maxQuestions: 2, queryUnits: packages.length, reconnaissanceReads: 0, fileReads: 6,
      fileReadsPerRepo: 4, refinementRounds: 0, refinementProbes: 0, deadlineMs: 60_000 },
  };
  await writeFile(join(work.cwd, "brief.json"), JSON.stringify(brief));
  const run = await invoke(work, ["find", "--brief", "brief.json", "--mode", "gh", "--no-cache", "--out", "receipt"]);
  expect(run.code, run.stderr + run.stdout).toBe(2);
  expect(run.stdout).toContain(`status: ${status}`);
  const raw = await readFile(join(work.cwd, "receipt", "evidence.json"), "utf8");
  const receipt = JSON.parse(raw);
  expect(receipt.status).toBe(status);
  expect(receipt.probeOutcomes.at(-1)).toMatchObject({
    status: "succeeded", resultClass: "pagination_limit", resultIds: [],
    searchReceipt: { httpStatus: 200, complete: false, rawCount: 0, requestCount: 1 },
  });
  if (status === "partial") {
    expect(receipt.probeOutcomes[0]).toMatchObject({
      resultClass: "visibility_limited", resultIds: [`${repo}:package.json`],
      searchReceipt: { httpStatus: 200, complete: true, visibilityLimited: true, publicLeadCount: 1 },
    });
    expect(receipt.probeOutcomes[0].searchReceipt).not.toHaveProperty("totalCount");
    expect(receipt.observations).toEqual([expect.objectContaining({ readOrigin: "search_lead" })]);
  } else {
    expect(receipt.observations).toEqual([]);
  }
  expect(raw).not.toContain("other/unconfirmed");
  expect(await readFile(join(work.cwd, "receipt", "research.md"), "utf8")).toContain("pagination_limit");
});
