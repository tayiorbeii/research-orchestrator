import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FileResearchCache, migrateLegacyCachedRun } from "../src/cache/FileResearchCache.js";
import { executeBrief } from "../src/core/brief/executeBrief.js";
import { loadFindParent } from "../src/core/contracts/findImplementations.js";
import type { EvidenceProvider } from "../src/core/ports/EvidenceProvider.js";
import { createServer } from "../src/mcp/server.js";
import { findImplementations, resolveProvider } from "../src/mcp/tools/findImplementations.js";
import type { ResearchBrief } from "../src/schemas/researchBrief.js";

const CLI_ENTRY = resolve("dist/cli.js");
const tempDirs: string[] = [];

beforeAll(async () => {
  if (await access(CLI_ENTRY).then(() => true, () => false)) return;
  await promisify(execFile)(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"]);
}, 120_000);

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function spawnCli(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveResult, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolveResult({ code, stdout, stderr }));
  });
}

function makeAnchor(id: string, provider: string) {
  return {
    id,
    provider,
    repo: "example/repo",
    path: "src/index.ts",
    startLine: 1,
    endLine: 1,
    matchText: "export const ok = true;",
    role: "behavior_proof",
    proofLevel: "partial" as const,
  };
}

function makeFeatureSpec() {
  return {
    featureKey: "legacy-compat-check",
    goal: "Check legacy cache migration",
    feature: "Check legacy cache migration",
    goalKind: "research" as const,
    stack: ["TypeScript"],
    libraries: [],
    providers: [],
    mustHave: [],
    shouldHave: [],
    exclude: [],
    requiredConcepts: [],
    likelyFiles: ["src/index.ts"],
    proofRequirements: [
      { key: "behavior_proof", description: "Has ok export", required: true, signals: ["ok"] },
    ],
  };
}

function makeLegacyV1Run(id: string) {
  const candidateAnchor = makeAnchor("ev-cand-1", "octocode");
  const scoredPosAnchor = makeAnchor("ev-pos-1", "octocode");
  const scoredNegAnchor = makeAnchor("ev-neg-1", "octocode");
  const answerAnchor = makeAnchor("ev-ans-1", "octocode");
  const mapAnchor = makeAnchor("ev-map-1", "octocode");

  return {
    id,
    providerName: "octocode",
    createdAt: "2026-06-01T00:00:00.000Z",
    goal: "Check legacy cache migration",
    featureSpec: makeFeatureSpec(),
    probes: [{ id: "p1", kind: "high_precision", query: "ok", rationale: "r", expectedSignals: [] }],
    candidates: [
      {
        repo: "example/repo",
        owner: "example",
        name: "repo",
        discoveredBy: ["p1"],
        matchedPaths: ["src/index.ts"],
        candidateSignals: [
          { key: "sig", label: "sig", source: "file", confidence: 0.8, evidence: [candidateAnchor] },
        ],
      },
    ],
    scoredCandidates: [
      {
        repo: "example/repo",
        score: 0.8,
        class: "production",
        positiveSignals: [
          { key: "pos", label: "pos", source: "file", confidence: 0.8, evidence: [scoredPosAnchor] },
        ],
        negativeSignals: [
          { key: "neg", label: "neg", source: "file", confidence: 0.2, evidence: [scoredNegAnchor] },
        ],
        missingProof: [],
        rejectionReasons: [],
        nextAction: "extract",
      },
    ],
    selectedRepos: ["example/repo"],
    explanations: [
      {
        repo: "example/repo",
        source: "octocode_fallback",
        answers: [{ question: "How?", answer: "See index.ts", evidence: [answerAnchor], confidence: 0.4, verified: false }],
        implementationMap: {
          dependencies: [],
          files: [{ path: "src/index.ts", role: "entry", evidence: [mapAnchor] }],
          serverFlow: [],
          clientFlow: [],
          environmentVariables: [],
          pitfalls: [],
        },
        warnings: [],
      },
    ],
    artifacts: [],
    warnings: [],
  };
}

function makeLegacyV2Run(id: string) {
  const v1 = makeLegacyV1Run(id);
  const obsAnchor = makeAnchor("ev-obs-1", "octocode");
  const resultAnsAnchor = makeAnchor("ev-res-ans-1", "octocode");
  const resultMapAnchor = makeAnchor("ev-res-map-1", "octocode");

  return {
    ...v1,
    schemaVersion: 2 as const,
    evidencePolicyVersion: "phase2_claim_evidence_v2" as const,
    evidenceOrigin: "repository_observation" as const,
    observations: [
      {
        id: "obs-1",
        kind: "repository_file" as const,
        repo: "example/repo",
        path: "src/index.ts",
        revisionStatus: "unknown" as const,
        excerpt: "export const ok = true;",
        startLine: 1,
        endLine: 1,
        retrievedAt: "2026-06-01T00:00:00.000Z",
        provider: "octocode",
        retrievalMethod: "getFile",
        readStatus: "complete" as const,
        origin: "engine" as const,
        anchor: obsAnchor,
      },
    ],
    assessments: [],
    coverage: [
      {
        questionId: "q1",
        status: "unresolved" as const,
        supportedClaimIds: [],
        partialClaimIds: [],
        contradictedClaimIds: [],
        unsatisfiedObligations: [],
        uninspectedCandidates: [],
        unavailableSources: [],
        suggestedNextActions: [],
      },
    ],
    outcome: { status: "inconclusive" as const, reasons: ["missing_required_proof"] },
    candidateStates: [{ repo: "example/repo", state: "inspected" as const }],
    explanationResults: [
      {
        repo: "example/repo",
        status: "succeeded" as const,
        explanation: {
          repo: "example/repo",
          source: "octocode_fallback",
          answers: [{ question: "How?", answer: "See index.ts", evidence: [resultAnsAnchor], confidence: 0.4, verified: false }],
          implementationMap: {
            dependencies: [],
            files: [{ path: "src/index.ts", role: "entry", evidence: [resultMapAnchor] }],
            serverFlow: [],
            clientFlow: [],
            environmentVariables: [],
            pitfalls: [],
          },
          warnings: [],
        },
      },
    ],
  };
}

describe("legacy cache compatibility & default github mode", () => {
  it("migrates legacy octocode fields in both v1 and v2 cached runs without mutating disk bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "ro-legacy-cache-"));
    tempDirs.push(root);
    const cacheDir = join(root, "cache");
    const runsDir = join(cacheDir, "runs");
    await mkdir(runsDir, { recursive: true });

    const v1RawObj = makeLegacyV1Run("legacy-v1-run");
    const v2RawObj = makeLegacyV2Run("legacy-v2-run");
    const v1Snapshot = structuredClone(v1RawObj);
    const migratedPure = migrateLegacyCachedRun(v1RawObj);
    expect(v1RawObj).toEqual(v1Snapshot);
    expect((migratedPure as { providerName: string }).providerName).toBe("github");

    const v1Path = join(runsDir, "legacy-v1-run.json");
    const v2Path = join(runsDir, "legacy-v2-run.json");
    const v1Bytes = JSON.stringify(v1RawObj, null, 2);
    const v2Bytes = JSON.stringify(v2RawObj, null, 2);
    await writeFile(v1Path, v1Bytes, "utf8");
    await writeFile(v2Path, v2Bytes, "utf8");

    const cache = new FileResearchCache(cacheDir);
    const detailedV1 = await cache.loadRunDetailed("legacy-v1-run");
    expect(detailedV1.status).toBe("legacy_v1");
    const loadedV1 = await cache.loadRun("legacy-v1-run");
    expect(loadedV1.providerName).toBe("github");
    expect(loadedV1.candidates[0]?.candidateSignals[0]?.evidence?.[0]?.provider).toBe("github");
    expect(loadedV1.scoredCandidates[0]?.positiveSignals[0]?.evidence?.[0]?.provider).toBe("github");
    expect(loadedV1.scoredCandidates[0]?.negativeSignals[0]?.evidence?.[0]?.provider).toBe("github");
    expect(loadedV1.explanations[0]?.source).toBe("github_fallback");
    expect(loadedV1.explanations[0]?.answers[0]?.evidence[0]?.provider).toBe("github");
    expect(loadedV1.explanations[0]?.implementationMap.files[0]?.evidence[0]?.provider).toBe("github");

    const detailedV2 = await cache.loadRunDetailed("legacy-v2-run");
    expect(detailedV2.status).toBe("ok");
    const loadedV2 = await cache.loadRun("legacy-v2-run");
    expect(loadedV2.providerName).toBe("github");
    expect(loadedV2.observations?.[0]?.provider).toBe("github");
    expect(loadedV2.observations?.[0]?.anchor?.provider).toBe("github");
    expect(loadedV2.candidates[0]?.candidateSignals[0]?.evidence?.[0]?.provider).toBe("github");
    expect(loadedV2.scoredCandidates[0]?.positiveSignals[0]?.evidence?.[0]?.provider).toBe("github");
    expect(loadedV2.scoredCandidates[0]?.negativeSignals[0]?.evidence?.[0]?.provider).toBe("github");
    expect(loadedV2.explanations[0]?.source).toBe("github_fallback");
    expect(loadedV2.explanations[0]?.answers[0]?.evidence[0]?.provider).toBe("github");
    expect(loadedV2.explanations[0]?.implementationMap.files[0]?.evidence[0]?.provider).toBe("github");
    const resultEntry = loadedV2.explanationResults?.[0];
    expect(resultEntry?.status).toBe("succeeded");
    if (resultEntry?.status === "succeeded") {
      expect(resultEntry.explanation.source).toBe("github_fallback");
      expect(resultEntry.explanation.answers[0]?.evidence[0]?.provider).toBe("github");
      expect(resultEntry.explanation.implementationMap.files[0]?.evidence[0]?.provider).toBe("github");
    }

    // Exercise CLI `artifacts --run-id` against both legacy v1 and v2 runs.
    const v1Cli = await spawnCli([
      "artifacts", "--run-id", "legacy-v1-run", "--out", join(root, "out-v1"), "--cache-dir", cacheDir,
    ]);
    expect(v1Cli.code, v1Cli.stderr).toBe(0);
    await access(join(root, "out-v1", "evidence.json"));

    const v2Cli = await spawnCli([
      "artifacts", "--run-id", "legacy-v2-run", "--out", join(root, "out-v2"), "--cache-dir", cacheDir,
    ]);
    expect(v2Cli.code, v2Cli.stderr).toBe(0);
    const evidenceJson = JSON.parse(await readFile(join(root, "out-v2", "evidence.json"), "utf8")) as {
      observations: Array<{ provider?: string; anchor?: { provider?: string } }>;
      explanationResults: Array<{ status: string; explanation?: { source: string } }>;
    };
    expect(evidenceJson.observations[0]?.provider).toBe("github");
    expect(evidenceJson.observations[0]?.anchor?.provider).toBe("github");
    expect(evidenceJson.explanationResults[0]?.explanation?.source).toBe("github_fallback");

    // Original JSON bytes on disk remain untouched.
    expect(await readFile(v1Path, "utf8")).toBe(v1Bytes);
    expect(await readFile(v2Path, "utf8")).toBe(v2Bytes);
  }, 30_000);

  it("defaults find to github mode and fails closed when unauthenticated (never silent mock)", async () => {
    vi.stubEnv("PATH", "");
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "");

    await expect(resolveProvider(undefined)).rejects.toMatchObject({ code: "provider_not_configured" });
    await expect(resolveProvider("octocode")).rejects.toMatchObject({ code: "invalid_mode", recoverable: false });
    await expect(resolveProvider("hybrid")).rejects.toMatchObject({ code: "invalid_mode", recoverable: false });
    await expect(findImplementations({ goal: "TypeScript Schema.Struct from effect" })).rejects.toMatchObject({
      code: "provider_not_configured",
    });

    const dir = await mkdtemp(join(tmpdir(), "ro-default-github-"));
    tempDirs.push(dir);
    const cliResult = await spawnCli(
      ["find", "--goal", "TypeScript Schema.Struct from effect", "--out", join(dir, "out"), "--no-cache"],
      { env: { PATH: "", GITHUB_TOKEN: "", GH_TOKEN: "" } },
    );
    expect(cliResult.code).toBe(1);
    expect(cliResult.stderr).toContain("error [provider_not_configured]");
  });

  it("rejects removed octocode and hybrid modes across CLI and MCP surfaces", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ro-removed-modes-"));
    tempDirs.push(dir);

    for (const removedMode of ["octocode", "hybrid"]) {
      const cliResult = await spawnCli([
        "find", "--goal", "TypeScript Schema.Struct from effect", "--out", join(dir, removedMode), "--mode", removedMode,
      ]);
      expect(cliResult.code).toBe(1);
      expect(cliResult.stderr).toContain("unknown --mode");
    }

    const server = createServer();
    const client = new Client({ name: "compat-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    try {
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(22);
      for (const tool of tools) {
        expect(tool.inputSchema.additionalProperties).toBe(false);
      }
      expect(JSON.stringify(tools)).not.toMatch(/octocode/i);

      for (const toolName of ["research.find", "research.findImplementations"]) {
        for (const removedMode of ["octocode", "hybrid"]) {
          await expect(
            client.callTool({ name: toolName, arguments: { goal: "TypeScript Schema.Struct from effect", mode: removedMode } }),
          ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
        }
      }

      await expect(
        client.callTool({
          name: "research.explainRepoPattern",
          arguments: { featureSpec: makeFeatureSpec(), repos: ["example/repo"], mode: "octocode" },
        }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

      await expect(
        client.callTool({
          name: "research.explainRepoPattern",
          arguments: { featureSpec: makeFeatureSpec(), repos: ["example/repo"], fallbackToOctocode: true },
        }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    } finally {
      await client.close();
    }
  });

  it("blocks resuming migrated octocode runs in github mode with zero network requests", async () => {
    const root = await mkdtemp(join(tmpdir(), "ro-legacy-resume-"));
    tempDirs.push(root);
    const cacheDir = join(root, "cache");
    const runsDir = join(cacheDir, "runs");
    const binDir = join(root, "bin");
    const logPath = join(root, "gh-api.log");
    await mkdir(runsDir, { recursive: true });
    await mkdir(binDir, { recursive: true });

    await writeFile(join(binDir, "gh"), `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(logPath)}, process.argv.slice(2).join(" ") + "\\n");
process.exit(0);
`, { mode: 0o755 });

    const brief: ResearchBrief = {
      id: "legacy-resume-brief",
      revision: 1,
      goal: "Check provider boundary across legacy octocode resume.",
      questions: [
        {
          id: "q1",
          statement: "Where is alphaToken implemented?",
          intentHints: ["implementation_behavior"],
          required: true,
          answerScope: "One file",
          obligations: [{ facts: [{ kind: "quotation", signals: ["alphaToken"] }], combine: "all", scope: "same_repository" }],
        },
      ],
      mechanisms: [],
      vocabulary: [
        { id: "v1", text: "alphaToken", questionIds: ["q1"], kind: "symbol", origin: "user_supplied", status: "observed", sourceRefs: ["operator-request"] },
      ],
      seeds: [],
      allowedSourceKinds: ["repository_file"],
      budgets: {
        maxQuestions: 4,
        queryUnits: 8,
        reconnaissanceReads: 2,
        fileReads: 12,
        fileReadsPerRepo: 4,
        refinementRounds: 0,
        refinementProbes: 0,
        deadlineMs: 60_000,
      },
      readiness: { status: "ready" },
      lookupOutcomes: [],
    };

    const runId = "legacy-octocode-v2-failed-probe";
    const legacyV2 = {
      ...makeLegacyV2Run(runId),
      brief,
      compiledProbes: [
        {
          id: "p1",
          questionIds: ["q1"],
          mechanismIds: [],
          termIds: ["v1"],
          purpose: "discovery",
          intent: "Find alphaToken",
          providerQuery: "alphaToken",
          providerArgs: { endpoint: "codeSearch" },
          expectedSourceKinds: ["repository_file"],
          expectedPaths: [],
          rationale: "Prior failed octocode bridge probe",
          alternativesLeftOpen: [],
          predecessorProbeIds: [],
        },
      ],
      probeOutcomes: [
        {
          probeId: "p1",
          status: "failed",
          errorClass: "ResearchError",
          failureKind: "transport_failure",
          reason: "Legacy bridge failed",
          resultIds: [],
          queryUnits: 1,
          requestCount: 1,
          durationMs: 5,
          predecessorProbeIds: [],
        },
      ],
      budgetLedger: {
        limits: brief.budgets,
        consumed: {
          queryUnits: 1,
          rpcCount: 1,
          unbudgetedMetadataCalls: 0,
          metadataCallBreakdown: {},
          reconnaissanceReads: 0,
          fileReads: 0,
          fileReadsByRepo: {},
          refinementRounds: 0,
          refinementProbes: 0,
        },
        startedAt: "2026-06-01T00:00:00.000Z",
        deadlineAt: "2026-06-01T00:01:00.000Z",
        cancelled: false,
      },
    };
    const runPath = join(runsDir, `${runId}.json`);
    const rawBytes = JSON.stringify(legacyV2, null, 2);
    await writeFile(runPath, rawBytes, "utf8");
    const briefPath = join(root, "brief.json");
    await writeFile(briefPath, JSON.stringify(brief, null, 2), "utf8");

    // 1. Reading artifacts continues to work without modifying the file on disk.
    const cache = new FileResearchCache(cacheDir);
    const loaded = await cache.loadRun(runId);
    expect(loaded.providerName).toBe("github");
    expect(await readFile(runPath, "utf8")).toBe(rawBytes);

    // 2. Resuming against github fails both at loadFindParent and executeBrief.
    await expect(loadFindParent(cache, runId, "github", brief.id)).rejects.toMatchObject({
      code: "invalid_resume",
      message: expect.stringContaining("Changing provider requires a fresh find"),
    });
    const fakeGithub = {
      name: "github",
      searchCapabilities: () => ({
        capabilityVersion: "github-gh-search-query-v1",
        revisionPinning: true,
        supportedQualifiers: { codeSearch: [], repoSearch: [] },
        codeSearch: true,
        repoSearch: true,
        issues: true,
        batch: { codeSearch: false, repoSearch: false },
      }),
    } as unknown as EvidenceProvider;
    await expect(
      executeBrief(brief, {
        provider: fakeGithub,
        resumeRun: loaded as Extract<typeof loaded, { schemaVersion: 2 }>,
      }),
    ).rejects.toThrow(/provider/i);

    // 3. CLI `find --resume` exits non-zero and issues zero provider/HTTP requests.
    const cliRes = await spawnCli(
      ["find", "--brief", briefPath, "--resume", runId, "--out", join(root, "resumed"), "--mode", "github", "--cache-dir", cacheDir],
      { env: { PATH: `${binDir}:${process.env.PATH ?? ""}`, GITHUB_TOKEN: "", GH_TOKEN: "" } },
    );
    expect(cliRes.code).toBe(1);
    expect(cliRes.stderr).toContain("error [invalid_resume]");
    await expect(access(logPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(runPath, "utf8")).toBe(rawBytes);
  });
});
