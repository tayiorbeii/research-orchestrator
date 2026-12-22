import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAnchors, runPipeline } from "../src/core/pipeline.js";
import { executeBrief } from "../src/core/brief/executeBrief.js";
import { compileProbes } from "../src/core/brief/compileProbes.js";
import { collectEvidence } from "../src/core/collectEvidence.js";
import { writeArtifacts } from "../src/core/writeArtifacts.js";
import { writePlanArtifact } from "../src/core/contracts/writePlanArtifact.js";
import { findImplementations } from "../src/core/contracts/findImplementations.js";
import { trackRepoVisibility, VERIFY_REPO_VISIBILITY_LIVE, type LiveVisibilityVerifiableProvider } from "../src/core/ports/ResearchRuntime.js";
import type { EvidenceProvider } from "../src/core/ports/EvidenceProvider.js";
import { attachSearchReceipts, projectSearchOutcome } from "../src/core/ports/searchCodeReceipt.js";
import { draftBriefFromGoal } from "../src/core/brief/draftBriefFromGoal.js";
import { redactSecrets } from "../src/core/redact.js";
import { MockEvidenceProvider } from "../src/adapters/MockEvidenceProvider.js";
import { GitHubEvidenceProvider } from "../src/adapters/GitHubEvidenceProvider.js";
import {
  CachedEvidenceProvider,
  openResearchDb,
  SqliteCacheStore,
  SqliteQuotaCoordinator,
} from "../src/adapters/sqlite-store/index.js";
import { FileResearchCache } from "../src/cache/FileResearchCache.js";
import type { ResearchRunV2 } from "../src/schemas/index.js";
import type { ResearchBrief } from "../src/schemas/researchBrief.js";

const GOAL = "Build a Next.js + Convex app with email magic links via Resend.";

it.each(["private", "404", "unknown"] as const)("withholds resumed evidence from the response and every artifact after final verification returns %s", async (state) => {
  const root = await mkdtemp(join(tmpdir(), "ro-resume-visibility-"));
  try {
    const repo = "example/widget";
    const path = "src/resume-visibility-example.ts";
    const skippedPath = "src/resume-visibility-other.ts";
    const snippet = "startWidget(); // WITHHELD_SOURCE";
    const brief = draftBriefFromGoal("Find widget startup");
    brief.questions[0]!.statement = `Does ${repo} start widgets in ${path}?`;
    brief.questions[0]!.obligations[0]!.facts = [{ kind: "quotation", signals: ["startWidget"], claimScope: "implemented" }];
    brief.seeds = [{ repo, origin: "user_supplied", paths: [path, skippedPath] }];
    brief.readiness = { status: "ready" };
    brief.lookupNeeds = [];
    brief.vocabulary = [{ id: "startup", text: "startWidget", questionIds: [brief.questions[0]!.id], kind: "symbol", origin: "user_supplied", status: "proposed" }];
    brief.budgets = { ...brief.budgets, queryUnits: 1, fileReads: 1, fileReadsPerRepo: 1, refinementRounds: 0 };
    let resumed = false;
    const provider: EvidenceProvider & LiveVisibilityVerifiableProvider = {
      name: "github",
      searchCapabilities: () => new MockEvidenceProvider().searchCapabilities(),
      searchCode: async ([probe]) => attachSearchReceipts([{ repo, path, probeId: probe!.id }], new Map([[probe!.id, {
        httpStatus: 200, requestCount: 1, complete: true, rawCount: 1, totalCount: 1, publicLeadCount: 1,
      }]])),
      searchRepos: async () => [],
      getRepoMetadata: async () => ({ repo, owner: "example", name: "widget", visibility: "public" }),
      getFile: async (request) => ({ ...request, provider: "github", readStatus: "complete", content: snippet }),
      [VERIFY_REPO_VISIBILITY_LIVE]: async () => {
        if (resumed && state === "404") return { repo, visibility: "unknown", inaccessible: true };
        return { repo, visibility: resumed && state !== "404" ? state : "public" };
      },
    };
    const runs = new FileResearchCache(root);
    const parent = await findImplementations({ brief, mode: "github" }, { provider, runs });
    expect(parent.outcome.status).toBe("complete");
    expect(parent.assessments.some(({ status }) => status === "supported")).toBe(true);
    expect(parent.probeOutcomes?.[0]).toMatchObject({ resultClass: "relevant_leads", searchReceipt: { publicLeadCount: 1 } });
    expect(parent.budgetLedger?.exhaustion?.referencedFiles).toContainEqual(expect.objectContaining({ repo, path: skippedPath }));
    expect((await runs.loadRun(parent.runId)).id).toBe(parent.runId);

    resumed = true;
    const outDir = join(root, "artifacts");
    const result = await findImplementations(
      { brief, mode: "github", resumeRunId: parent.runId, outDir, budgetOverrides: { fileReads: 2, fileReadsPerRepo: 2 } },
      { provider, runs },
    );
    expect(result.outcome.status).toBe("inconclusive");
    expect(result).toMatchObject({ candidates: [], selectedRepos: [], observations: [], assessments: [], evidence: [] });
    const evidenceText = await readFile(join(outDir, "evidence.json"), "utf8");
    const evidence = JSON.parse(evidenceText);
    expect(evidence).toMatchObject({
      status: "inconclusive", outcome: result.outcome, coverage: result.coverage,
      observations: [], assessments: [], evidence: [], warnings: result.warnings,
    });
    expect(result.probeOutcomes?.[0]).toMatchObject({
      resultClass: "visibility_limited", resultIds: [],
      searchReceipt: { httpStatus: 200, visibilityLimited: true, publicLeadCount: 0 },
    });
    expect(result.probeOutcomes?.[0]?.searchReceipt).not.toHaveProperty("rawCount");
    expect(result.probeOutcomes?.[0]?.searchReceipt).not.toHaveProperty("totalCount");
    expect(evidence.probeOutcomes).toEqual(result.probeOutcomes);
    expect(result.coverage.flatMap((item) => item.candidateGaps ?? [])).toEqual([]);
    expect(result.budgetLedger?.exhaustion?.referencedFiles ?? []).toEqual([]);
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^\d+ items withheld: repository not confirmed public\.$/)]));
    const markdown = await Promise.all(["research.md", "plan.md", "implementation-checklist.md"].map((name) => readFile(join(outDir, name), "utf8")));
    for (const output of [JSON.stringify(result), evidenceText, ...markdown]) {
      for (const withheld of [repo, path, skippedPath, snippet]) expect(output).not.toContain(withheld);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["no-candidate", "public-file", "missing-public-file", "unscheduled", "rejected-qualifier", "case-variant", "repo-alias-overlap"] as const)(
  "withholds unconfirmed scope and preserves only corroborated paths (%s)", async (scenario) => {
  const root = await mkdtemp(join(tmpdir(), "ro-search-scope-visibility-"));
  try {
    const repo = "sample-owner/withheld-scope";
    const dir = scenario === "repo-alias-overlap" ? `src/${repo.toUpperCase()}` : "withheld-directory";
    const filename = "withheld-filename.ts";
    const path = `${dir}/${filename}`;
    const brief = draftBriefFromGoal("Find a public fixture symbol");
    const question = brief.questions[0]!;
    question.statement = `Does ${repo} define PublicFixtureSymbol in ${path}?`;
    question.obligations[0]!.facts = [{ kind: "quotation", signals: ["PublicFixtureSymbol"], path, claimScope: "implemented" }];
    const publicRepo = "example/public-scope";
    const publicFile = scenario === "public-file" || scenario === "missing-public-file" || scenario === "case-variant" || scenario === "repo-alias-overlap";
    const publicPath = scenario === "missing-public-file" || scenario === "repo-alias-overlap" ? path
      : scenario === "case-variant" ? path.toUpperCase() : `src/${filename}`;
    const invalidQualifier = "unsupported?private-directory";
    const proposedQualifiers = [`repo:${repo}`];
    if (scenario === "rejected-qualifier") {
      proposedQualifiers.push(`path:${invalidQualifier}`);
      question.statement = `Does ${repo} define PublicFixtureSymbol?`;
      question.answerScope = `Inspect ${invalidQualifier}`;
      question.obligations[0]!.facts = [{ kind: "quotation", signals: ["PublicFixtureSymbol"] }];
    }
    brief.seeds = publicFile ? [{ repo: publicRepo, origin: "user_supplied", paths: scenario === "case-variant" ? [path, publicPath] : [publicPath] }] : [];
    brief.vocabulary = [{ id: "fixture", text: "PublicFixtureSymbol", kind: "symbol", questionIds: [question.id],
      origin: "user_supplied", status: "proposed", proposedQualifiers }];
    brief.readiness = { status: "ready" };
    brief.lookupNeeds = [];
    const provider = new GitHubEvidenceProvider({ token: "fixture", fetchImpl: async () => Response.json({
      total_count: 1, incomplete_results: false, items: [{ repository: { full_name: repo, private: true }, path }],
    }) });
    if (scenario === "rejected-qualifier") {
      const limits = { ...brief.budgets, queryUnits: 0 };
      const compilation = compileProbes(brief, provider.searchCapabilities(), {
        limits, cancelled: false, consumed: {
          queryUnits: 0, rpcCount: 0, reconnaissanceReads: 0, fileReads: 0, fileReadsByRepo: {},
          refinementRounds: 0, refinementProbes: 0,
        },
      });
      expect(compilation.probes).toEqual([]);
      expect(compilation.failures).toContainEqual(expect.objectContaining({ qualifier: "unsupported_qualifier_value" }));
    }
    if (publicFile) {
      provider.getRepoMetadata = async () => ({ repo: publicRepo, owner: "example", name: "public-scope", visibility: "public" });
      provider.resolveRevision = async () => ({ sha: "b".repeat(40), ref: "main", source: "provider" });
      provider.getFile = async (request) => request.path === path && scenario !== "repo-alias-overlap"
        ? { ...request, provider: "github", readStatus: "unavailable", unavailableReason: `File missing: ${path}` }
        : { ...request, provider: "github", readStatus: "complete", startLine: 1, endLine: 1, content: "const PublicFixtureSymbol = 1;" };
      Object.assign(provider, { [VERIFY_REPO_VISIBILITY_LIVE]: async () => ({ repo: publicRepo, visibility: "public" }) });
    }
    const result = await findImplementations(
      { brief, mode: "github", noCache: true, outDir: root, budgetOverrides: { queryUnits: scenario === "unscheduled" || scenario === "rejected-qualifier" ? 0 : 1 } },
      { provider, runs: new FileResearchCache(root), executeBrief: async (...args) => {
        const internal = await executeBrief(...args);
        if (scenario === "repo-alias-overlap") {
          expect(internal.assessments).toContainEqual(expect.objectContaining({ status: "supported" }));
          expect(internal.selectedRepos).toEqual([publicRepo]);
          expect(internal.candidateStates).toContainEqual(expect.objectContaining({ repo: publicRepo, state: "eligible" }));
        }
        return internal;
      } },
    );
    expect(result.candidates.map(({ repo: name }) => name)).toEqual(publicFile ? [publicRepo] : []);
    if (scenario === "unscheduled" || scenario === "rejected-qualifier") expect(result.probeOutcomes).toEqual([]);
    else expect(result.probeOutcomes?.[0]).toMatchObject({ resultClass: "visibility_limited" });
    const markdown = await Promise.all(["evidence.json", "research.md", "plan.md", "implementation-checklist.md"].map((name) => readFile(join(root, name), "utf8")));
    for (const output of [JSON.stringify(result), ...markdown]) {
      for (const hidden of [repo, invalidQualifier]) expect(output.toLowerCase()).not.toContain(hidden);
      for (const hidden of [dir, path]) expect(output).not.toContain(hidden);
      if (scenario !== "public-file" && scenario !== "repo-alias-overlap") expect(output).not.toContain(filename);
    }
    if (scenario === "repo-alias-overlap") {
      const projected = {
        selectedRepos: [], candidateStates: [expect.objectContaining({ repo: publicRepo, state: "uninspected" })],
        coverage: [expect.objectContaining({ status: "unresolved" })], outcome: expect.objectContaining({ status: "inconclusive" }),
        evidence: [],
      };
      expect(result).toMatchObject(projected);
      expect(JSON.parse(markdown[0]!)).toMatchObject(projected);
    }
    if (scenario === "public-file" || scenario === "case-variant") expect(result.observations).toContainEqual(expect.objectContaining({ repo: publicRepo, path: publicPath, readStatus: "complete" }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("strips unseen totals from saved receipts with surviving public hits", () => {
  const resultIds = ["example/public:src/result.ts"];
  const saved = {
    probeId: "probe", status: "succeeded" as const, resultClass: "pagination_limit" as const, basis: "Incomplete response",
    truncated: true, queryUnits: 1, requestCount: 1, durationMs: 1, predecessorProbeIds: [], resultIds,
    searchReceipt: { requestCount: 1, httpStatus: 200, totalCount: 99, rawCount: 1, publicLeadCount: 1, complete: false },
  };
  const published = projectSearchOutcome(saved, resultIds);
  expect(published.searchReceipt).not.toHaveProperty("totalCount");
  expect(published).toMatchObject({ resultIds, resultClass: "pagination_limit", searchReceipt: { rawCount: 1, publicLeadCount: 1 } });
  expect(saved.searchReceipt.totalCount).toBe(99);
});

describe("writeArtifacts", () => {
  let outDir: string;
  let run: ResearchRunV2;

  beforeAll(async () => {
    outDir = await mkdtemp(join(tmpdir(), "ro-artifacts-"));
    run = await runPipeline({
      goal: GOAL,
      provider: new MockEvidenceProvider(),
      deterministic: true,
    });
    await writeArtifacts(run, outDir, { evidence: runAnchors(run) });
  });

  afterAll(async () => {
    await rm(outDir, { recursive: true, force: true });
  });

  it("writes all four expected artifacts", async () => {
    const files = await readdir(outDir);
    expect(files.sort()).toEqual([
      "evidence.json",
      "implementation-checklist.md",
      "plan.md",
      "research.md",
    ]);
  });

  it("keeps mock origin visible in all four artifact formats", async () => {
    for (const file of ["research.md", "plan.md", "implementation-checklist.md"]) {
      expect(await readFile(join(outDir, file), "utf8")).toContain("Synthetic/mock evidence");
    }
    const evidence = JSON.parse(await readFile(join(outDir, "evidence.json"), "utf8")) as {
      evidenceOrigin: string;
      evidencePolicyVersion: string;
    };
    expect(evidence.evidenceOrigin).toBe("synthetic_mock");
    expect(evidence.evidencePolicyVersion).toBe("phase2_claim_evidence_v2");
  });

  it("research.md contains the required sections and evidence", async () => {
    const research = await readFile(join(outDir, "research.md"), "utf8");
    expect(research).toContain("Synthetic/mock evidence");
    expect(research).toContain("## Findings by question");
    expect(research).toContain("## What was searched");
    expect(research).toContain("## Budget receipt");
    expect(research).toContain("`convex/auth.ts`");
    expect(research).not.toContain("**Server flow**");
    expect(research).not.toContain("implementation file");
  });

  it("evidence.json is valid JSON and every selected repo has >= 3 anchors", async () => {
    const evidence = JSON.parse(await readFile(join(outDir, "evidence.json"), "utf8")) as {
      selectedRepos: string[];
      evidence: Array<{ repo?: string; path: string; proofLevel: string }>;
    };
    expect(evidence.selectedRepos.length).toBeGreaterThan(0);
    for (const repo of evidence.selectedRepos) {
      const anchors = evidence.evidence.filter((a) => a.repo === repo);
      expect(anchors.length, `anchors for ${repo}`).toBeGreaterThanOrEqual(3);
    }
  });

  it("plan.md includes what the evidence supports, gaps, and references", async () => {
    const plan = await readFile(join(outDir, "plan.md"), "utf8");
    expect(plan).toContain("## What the evidence supports");
    expect(plan).toContain("## Gaps");
    expect(plan).toContain("## Verification steps");
    expect(plan).not.toContain("AUTH_RESEND_KEY");
    expect(plan).toContain("## References");
    expect(plan).toContain("github.com/headcodecms/headcodecms");
  });

  it("redacts secret values but keeps env var names", async () => {
    const files = await readdir(outDir);
    for (const file of files) {
      const content = await readFile(join(outDir, file), "utf8");
      // The mock README contains a fake Resend key value; it must never leak.
      expect(content).not.toContain("re_FAKEFAKEFAKEFAKEFAKE1234");
    }
  });

  it("is deterministic for mock runs", async () => {
    const again = await runPipeline({
      goal: GOAL,
      provider: new MockEvidenceProvider(),
      deterministic: true,
    });
    expect(again.id).toBe(run.id);
    expect(again.createdAt).toBe(run.createdAt);
    expect(again.assessments).toEqual(run.assessments);
    expect(again.coverage).toEqual(run.coverage);
    expect(runAnchors(again)).toEqual(runAnchors(run));
  });
});

describe("redactSecrets", () => {
  it("redacts env-style secret assignments but keeps the name", () => {
    const out = redactSecrets("AUTH_RESEND_KEY=re_abc123def456ghi789\nSITE_URL=http://localhost");
    expect(out).toContain("AUTH_RESEND_KEY=[REDACTED]");
    expect(out).toContain("SITE_URL=http://localhost");
  });

  it("redacts JSON secret values", () => {
    const out = redactSecrets('{"GITHUB_TOKEN": "ghp_abcdefghijklmnopqrstuv123456"}');
    expect(out).toContain('"GITHUB_TOKEN": "[REDACTED]"');
    expect(out).not.toContain("ghp_abcdefghijklmnopqrstuv123456");
  });

  it("redacts bare token shapes", () => {
    const out = redactSecrets("token ghp_abcdefghijklmnopqrstuv123456 and key sk_live_abcdef123456");
    expect(out).not.toContain("ghp_abcdefghijklmnopqrstuv123456");
    expect(out).not.toContain("sk_live_abcdef123456");
  });
});

describe("writePlanArtifact unconfirmed visibility guard", () => {
  it("omits source excerpts and assessments for unconfirmed inline repository runs unless persistPrivateEvidence is true", async () => {
    const root = await mkdtemp(join(tmpdir(), "ro-inline-vis-"));
    try {
      const sha = "a".repeat(40);
      const mockRun = await runPipeline({ goal: GOAL, provider: new MockEvidenceProvider(), deterministic: true });
      const firstAnchor = runAnchors(mockRun)[0]!;
      const inlineAnchor = {
        ...firstAnchor,
        id: "inline-anchor-1",
        provider: "github" as const,
        repo: "unconfirmed/repo",
        ref: sha,
        path: "pyproject.toml",
        matchText: 'secret_version = "9.8.7"',
      };
      const inlineExplanation = {
        repo: "unconfirmed/repo",
        source: "github_fallback" as const,
        answers: [{ question: "How?", answer: "Calls internal 9.8.7 flow", confidence: 0.9, verified: true, evidence: [inlineAnchor] }],
        implementationMap: {
          dependencies: ["internal-secret-pkg"],
          files: [{ path: "src/index.ts", role: "entry", keyExports: ["secretExport987"], evidence: [inlineAnchor] }],
          serverFlow: ["secretServerStep"],
          clientFlow: [],
          environmentVariables: ["SECRET_INTERNAL_FLAG"],
          pitfalls: ["secretPitfall"],
        },
        warnings: [],
      };
      const inlineRun = {
        ...mockRun,
        providerName: "github" as const,
        evidenceOrigin: "repository_observation" as const,
        selectedRepos: ["unconfirmed/repo"],
        candidates: mockRun.candidates.slice(0, 1).map((c) => ({
          ...c,
          repo: "unconfirmed/repo",
          owner: "unconfirmed",
          name: "repo",
          candidateSignals: c.candidateSignals.slice(0, 1).map((s) => ({
            ...s,
            source: "file" as const,
            evidence: [inlineAnchor],
          })),
        })),
        scoredCandidates: mockRun.scoredCandidates.slice(0, 1).map((sc) => ({
          ...sc,
          repo: "unconfirmed/repo",
          positiveSignals: [],
          negativeSignals: [],
        })),
        observations: [
          {
            id: "obs-inline-1",
            kind: "repository_file" as const,
            repo: "unconfirmed/repo",
            path: "pyproject.toml",
            requestedRevision: sha,
            resolvedRevision: sha,
            revisionStatus: "immutable" as const,
            excerpt: 'secret_version = "9.8.7"',
            startLine: 1,
            endLine: 1,
            retrievedAt: mockRun.createdAt,
            provider: "github" as const,
            retrievalMethod: "getFile",
            readStatus: "complete" as const,
            origin: "engine" as const,
            anchor: inlineAnchor,
          },
        ],
        assessments: [
          {
            claimId: "claim-inline-1",
            questionId: mockRun.assessments[0]!.questionId,
            subject: { repo: "unconfirmed/repo", revision: sha },
            assertion: "package example-pkg is declared",
            requiredObservationIds: ["obs-inline-1"],
            status: "supported" as const,
            method: "dependency_declaration" as const,
            assessorOrigin: "engine" as const,
            evidencePolicyVersion: "phase2_claim_evidence_v2" as const,
            rationale: "Observed version 9.8.7 in pyproject.toml.",
            remainingObligations: [],
            limitations: ["Declaration was found at observed constraint 9.8.7"],
          },
        ],
        explanations: [inlineExplanation],
        explanationResults: [{ repo: "unconfirmed/repo", status: "succeeded" as const, explanation: inlineExplanation }],
      };

      const failClosedDir = join(root, "fail-closed");
      const emptyRuns = {
        loadRun: async () => {
          throw new Error("unused");
        },
      };
      await writePlanArtifact(
        { researchRun: inlineRun, evidence: [inlineAnchor], outDir: failClosedDir },
        emptyRuns,
      );
      const safeEvidenceJson = await readFile(join(failClosedDir, "evidence.json"), "utf8");
      const safeResearchMd = await readFile(join(failClosedDir, "research.md"), "utf8");
      expect(safeEvidenceJson).not.toContain("9.8.7");
      expect(safeEvidenceJson).not.toContain("secretExport987");
      expect(safeEvidenceJson).not.toContain("internal-secret-pkg");
      expect(safeResearchMd).not.toContain("9.8.7");
      const parsedSafe = JSON.parse(safeEvidenceJson) as {
        observations: Array<{ excerpt?: string; redacted?: boolean }>;
        evidence: Array<{ matchText?: string }>;
      };
      expect(parsedSafe.observations[0]?.excerpt).toBeUndefined();
      expect(parsedSafe.observations[0]?.redacted).toBe(true);
      expect(parsedSafe.evidence[0]?.matchText).toBeUndefined();

      const optInDir = join(root, "opt-in");
      await writePlanArtifact(
        { researchRun: inlineRun, evidence: [inlineAnchor], outDir: optInDir, persistPrivateEvidence: true },
        emptyRuns,
      );
      const optInEvidenceJson = await readFile(join(optInDir, "evidence.json"), "utf8");
      expect(optInEvidenceJson).toContain("9.8.7");
      expect(optInEvidenceJson).toContain("secretExport987");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not let mixed mock markers or inline synthetic_mock claims bypass private scrubbing", async () => {
    const root = await mkdtemp(join(tmpdir(), "ro-mixed-mock-"));
    try {
      const sha = "b".repeat(40);
      const mockRun = await runPipeline({ goal: GOAL, provider: new MockEvidenceProvider(), deterministic: true });
      const baseAnchor = runAnchors(mockRun)[0]!;
      const privateAnchor = {
        ...baseAnchor,
        id: "private-anchor-1",
        provider: "github" as const,
        repo: "acme/private-repo",
        ref: sha,
        path: "package.json",
        matchText: "RESTRICTED_MATCH_987",
      };
      const mockAnchor = { ...baseAnchor, id: "mock-anchor-1", provider: "mock" as const };
      const privateExplanation = {
        repo: "acme/private-repo",
        source: "github_fallback" as const,
        answers: [{ question: "How?", answer: "Private answer RESTRICTED_MATCH_987", confidence: 0.9, verified: true, evidence: [privateAnchor] }],
        implementationMap: {
          dependencies: ["restricted-internal-dep"],
          files: [{ path: "src/private.ts", role: "entry", keyExports: ["restrictedHelper987"], evidence: [privateAnchor] }],
          serverFlow: [],
          clientFlow: [],
          environmentVariables: [],
          pitfalls: [],
        },
        warnings: [],
      };
      const basePrivateRun = {
        ...mockRun,
        candidates: [
          {
            ...mockRun.candidates[0]!,
            repo: "acme/private-repo",
            owner: "acme",
            name: "private-repo",
            raw: { private: true, note: "RESTRICTED_RAW_987" },
            candidateSignals: [{ key: "s1", label: "s1", source: "mock" as const, confidence: 0.5, evidence: [mockAnchor] }],
          },
        ],
        observations: [
          {
            id: "obs-priv-1",
            kind: "repository_file" as const,
            repo: "acme/private-repo",
            path: "package.json",
            requestedRevision: sha,
            resolvedRevision: sha,
            revisionStatus: "immutable" as const,
            excerpt: "RESTRICTED_EXCERPT_987",
            startLine: 1,
            endLine: 1,
            retrievedAt: mockRun.createdAt,
            provider: "github" as const,
            retrievalMethod: "getFile",
            readStatus: "complete" as const,
            origin: "engine" as const,
            anchor: privateAnchor,
          },
        ],
        assessments: [
          {
            claimId: "claim-priv-1",
            questionId: mockRun.assessments[0]!.questionId,
            subject: { repo: "acme/private-repo", revision: sha },
            assertion: "declares package",
            requiredObservationIds: ["obs-priv-1"],
            status: "supported" as const,
            method: "dependency_declaration" as const,
            assessorOrigin: "engine" as const,
            evidencePolicyVersion: "phase2_claim_evidence_v2" as const,
            rationale: "RESTRICTED_RATIONALE_987",
            remainingObligations: [],
            limitations: ["RESTRICTED_LIMITATION_987"],
          },
        ],
        explanations: [privateExplanation],
        explanationResults: [{ repo: "acme/private-repo", status: "succeeded" as const, explanation: privateExplanation }],
        warnings: [
          "source reference: acme/private-repo:package.json (obs-priv-1) references scripts/helper.sh (node ./scripts/helper.sh (RESTRICTED_ARG)); scheduled within the file-read budget.",
          "source reference: public/repo:package.json (obs-pub-1) references scripts/ok.sh (node ./scripts/ok.sh); not read because the repository file-read budget was exhausted.",
        ],
      };

      const mixedLegacyDir = join(root, "mixed-legacy");
      const { evidenceOrigin: _omittedOrigin, providerName: _omittedProvider, ...legacyMixedRun } = basePrivateRun;
      await writeArtifacts(legacyMixedRun, mixedLegacyDir, {
        evidence: [privateAnchor, mockAnchor],
        repoVisibility: new Map([["acme/private-repo", "private"], ["public/repo", "public"]]),
      });
      const mixedJson = await readFile(join(mixedLegacyDir, "evidence.json"), "utf8");
      for (const redacted of ["RESTRICTED_MATCH_987", "RESTRICTED_RAW_987", "RESTRICTED_EXCERPT_987", "RESTRICTED_RATIONALE_987", "RESTRICTED_LIMITATION_987", "restricted-internal-dep", "restrictedHelper987", "RESTRICTED_ARG"]) {
        expect(mixedJson).not.toContain(redacted);
      }
      expect(mixedJson).toContain("source reference: acme/private-repo: details omitted for private or unconfirmed-visibility repository.");
      expect(mixedJson).toContain("source reference: public/repo:package.json (obs-pub-1) references scripts/ok.sh (node ./scripts/ok.sh); not read because the repository file-read budget was exhausted.");

      const spoofedInlineDir = join(root, "spoofed-inline");
      const emptyRuns = { loadRun: async () => { throw new Error("unused"); } };
      await writePlanArtifact(
        {
          researchRun: { ...basePrivateRun, evidenceOrigin: "synthetic_mock", providerName: "mock" },
          evidence: [privateAnchor],
          outDir: spoofedInlineDir,
        },
        emptyRuns,
      );
      const spoofedJson = await readFile(join(spoofedInlineDir, "evidence.json"), "utf8");
      for (const redacted of ["RESTRICTED_MATCH_987", "RESTRICTED_RAW_987", "RESTRICTED_EXCERPT_987", "RESTRICTED_RATIONALE_987", "restricted-internal-dep", "restrictedHelper987", "RESTRICTED_ARG"]) {
        expect(spoofedJson).not.toContain(redacted);
      }
      expect(spoofedJson).toContain("source reference: public/repo: details omitted for private or unconfirmed-visibility repository.");

      // Even when EVERY label is spoofed to "mock" / "synthetic_mock", inline writePlanArtifact
      // and explicit repoVisibility still enforce private/unconfirmed scrubbing, including spaced paths.
      const allMockAnchor = { ...privateAnchor, provider: "mock" as const };
      const allMockExplanation = { ...privateExplanation, source: "mock" as const, evidenceOrigin: "synthetic_mock" as const, answers: [{ ...privateExplanation.answers[0]!, evidence: [allMockAnchor] }], implementationMap: { ...privateExplanation.implementationMap, files: [{ ...privateExplanation.implementationMap.files[0]!, evidence: [allMockAnchor] }] } };
      const allMockSpoofRun = {
        ...basePrivateRun,
        evidenceOrigin: "synthetic_mock" as const,
        providerName: "mock" as const,
        candidates: [{ ...basePrivateRun.candidates[0]!, raw: { note: "RESTRICTED_RAW_987" } }],
        observations: [{ ...basePrivateRun.observations[0]!, provider: "mock" as const, anchor: allMockAnchor }],
        assessments: [{ ...basePrivateRun.assessments[0]!, evidenceOrigin: "synthetic" as const }],
        explanations: [allMockExplanation],
        explanationResults: [{ repo: "acme/private-repo", status: "succeeded" as const, explanation: allMockExplanation }],
        warnings: [
          "source reference: acme/private-repo:my app/package.json (obs-priv-1) references my app/scripts/helper.sh (node ./scripts/helper.sh (RESTRICTED_ARG)); scheduled within the file-read budget.",
        ],
      };

      const allMockInlineDir = join(root, "all-mock-inline");
      await writePlanArtifact(
        { researchRun: allMockSpoofRun, evidence: [allMockAnchor], outDir: allMockInlineDir },
        emptyRuns,
      );
      const allMockInlineJson = await readFile(join(allMockInlineDir, "evidence.json"), "utf8");
      for (const redacted of ["RESTRICTED_MATCH_987", "RESTRICTED_RAW_987", "RESTRICTED_EXCERPT_987", "RESTRICTED_RATIONALE_987", "restricted-internal-dep", "restrictedHelper987", "RESTRICTED_ARG"]) {
        expect(allMockInlineJson).not.toContain(redacted);
      }
      expect(allMockInlineJson).toContain("source reference: acme/private-repo: details omitted for private or unconfirmed-visibility repository.");

      const allMockVisibilityDir = join(root, "all-mock-vis");
      await writeArtifacts(allMockSpoofRun, allMockVisibilityDir, {
        evidence: [allMockAnchor],
        repoVisibility: new Map([["acme/private-repo", "private"]]),
      });
      const allMockVisJson = await readFile(join(allMockVisibilityDir, "evidence.json"), "utf8");
      for (const redacted of ["RESTRICTED_MATCH_987", "RESTRICTED_RAW_987", "RESTRICTED_EXCERPT_987", "RESTRICTED_RATIONALE_987", "restricted-internal-dep", "restrictedHelper987", "RESTRICTED_ARG"]) {
        expect(allMockVisJson).not.toContain(redacted);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("omits source-reference match details for unconfirmed/private repos during collection and findImplementations", async () => {
    const sha = "c".repeat(40);
    const liveProvider = {
      name: "github" as const,
      searchCapabilities: () => ({
        capabilityVersion: "v1",
        revisionPinning: true,
        supportedQualifiers: { codeSearch: [], repoSearch: [] },
        codeSearch: true,
        repoSearch: true,
        issues: false,
        batch: { codeSearch: false, repoSearch: false },
      }),
      searchCode: async () => [],
      searchRepos: async () => [],
      getRepoMetadata: async () => { throw new Error("metadata lookup unavailable"); },
      resolveRevision: async () => ({ sha, status: "immutable" as const }),
      getFile: async ({ repo, path }: { repo: string; path: string }) => ({
        provider: "github" as const,
        repo,
        path,
        readStatus: "complete" as const,
        resolvedRevision: sha,
        content: path === "package.json"
          ? '{"scripts":{"a":"echo 1 && node ./scripts/helper-a.sh","b":"echo 2 && node ./scripts/helper-b.sh"}}'
          : "console.log('ok');",
      }),
    };
    const spec = {
      goal: "Check script ref",
      goalKind: "research" as const,
      requirements: [{ key: "q1", description: "Check", required: true, signals: ["scripts"] }],
      likelyFiles: [],
      ecosystem: [],
      requiredConcepts: [],
    };
    const candidate = {
      repo: "acme/unconfirmed",
      owner: "acme",
      name: "unconfirmed",
      discoveredBy: ["test"],
      matchedPaths: ["package.json", "f1.ts", "f2.ts", "f3.ts", "f4.ts", "f5.ts", "f6.ts", "f7.ts", "f8.ts", "f9.ts", "f10.ts"],
      candidateSignals: [],
    };

    // Unconfirmed visibility (omitted or unknown map entry) fails closed on literal quotations.
    for (const repoVisibility of [undefined, new Map([["acme/unconfirmed", "unknown" as const]])]) {
      const collected = await collectEvidence(liveProvider as never, spec, candidate, undefined, { repoVisibility });
      const refWarnings = collected.warnings.filter((w) => w.startsWith("source reference:"));
      expect(refWarnings.length).toBeGreaterThanOrEqual(2);
      expect(refWarnings.join("\n")).toContain("references scripts/helper-a.sh; scheduled within the file-read budget.");
      expect(refWarnings.join("\n")).toContain("references scripts/helper-b.sh; not read because the repository file-read budget was exhausted.");
      expect(refWarnings.join("\n")).not.toContain("node ./scripts/helper-a.sh");
      expect(refWarnings.join("\n")).not.toContain("node ./scripts/helper-b.sh");
    }

    // Confirmed public visibility retains literal quotations.
    const publicCollected = await collectEvidence(liveProvider as never, spec, candidate, undefined, {
      repoVisibility: new Map([["acme/unconfirmed", "public"]]),
    });
    expect(publicCollected.warnings.join("\n")).toContain("(node ./scripts/helper-a.sh); scheduled within the file-read budget.");

    // findImplementations also omits source-reference quotations when metadata lookup fails.
    const brief: ResearchBrief = {
      id: "unconfirmed-source-ref",
      revision: 1,
      goal: "Check script ref",
      questions: [{
        id: "q1",
        statement: "Does package.json declare example-pkg?",
        intentHints: ["library_usage"],
        required: true,
        answerScope: "one declaration",
        obligations: [{ facts: [{ kind: "dependency", packageName: "example-pkg", file: "package.json" }], combine: "all", scope: "same_repository" }],
      }],
      mechanisms: [],
      vocabulary: [{ id: "v1", text: "example-pkg", questionIds: ["q1"], kind: "package", origin: "user_supplied", status: "observed", sourceRefs: ["operator-request"] }],
      seeds: [{ repo: "acme/unconfirmed", origin: "user_supplied", paths: ["package.json"] }],
      allowedSourceKinds: ["repository_file"],
      budgets: { maxQuestions: 2, queryUnits: 0, reconnaissanceReads: 0, fileReads: 4, fileReadsPerRepo: 4, refinementRounds: 0, refinementProbes: 0, deadlineMs: 60_000 },
      readiness: { status: "ready" },
      lookupOutcomes: [],
    };
    const found = await findImplementations(
      { brief, mode: "github" },
      { provider: liveProvider as never, runs: { loadRun: async () => { throw new Error("unused"); }, saveRun: async () => "" }, noCache: true },
    );
    expect(found.warnings.join("\n")).toContain("items withheld: repository not confirmed public.");
    expect(JSON.stringify(found)).not.toContain("scripts/helper-a.sh");
  });

  it("downgrades stale cached public visibility when getRepoMetadata fails and sanitizes runId evidence and spaced obs ids", async () => {
    const sha = "d".repeat(40);
    const searchPublicProvider = {
      name: "github" as const,
      searchCapabilities: () => ({
        capabilityVersion: "v1",
        revisionPinning: true,
        supportedQualifiers: { codeSearch: [], repoSearch: [] },
        codeSearch: true,
        repoSearch: true,
        issues: false,
        batch: { codeSearch: false, repoSearch: false },
      }),
      searchCode: async () => [
        { repo: "acme/flipped", path: "package.json", probeId: "p1", visibility: "public" as const },
      ],
      searchRepos: async () => [],
      getRepoMetadata: async () => { throw new Error("not found after privatization"); },
      resolveRevision: async () => ({ sha, status: "immutable" as const }),
      getFile: async ({ repo, path }: { repo: string; path: string }) => ({
        provider: "github" as const,
        repo,
        path,
        readStatus: "complete" as const,
        resolvedRevision: sha,
        content: path === "package.json"
          ? '{"scripts":{"a":"echo 1 && node ./scripts/flipped-helper.sh"}}'
          : "console.log('ok');",
      }),
    };
    const tracked = trackRepoVisibility(searchPublicProvider as never);
    await tracked.provider.searchCode([]);
    expect(tracked.visibility.get("acme/flipped")).toBe("public");
    await expect(tracked.provider.getRepoMetadata({ repo: "acme/flipped" })).rejects.toThrow(/privatization/);
    expect(tracked.visibility.get("acme/flipped")).toBe("unknown");
    // Non-authoritative cached search hit must not upgrade "unknown" back to "public".
    await tracked.provider.searchCode([]);
    expect(tracked.visibility.get("acme/flipped")).toBe("unknown");

    // Canonical rename with unknown metadata must downgrade BOTH requested and canonical names.
    const renameProvider = {
      name: "github" as const,
      searchCode: async () => [{ repo: "old/alias", path: "package.json", probeId: "p1", visibility: "public" as const }],
      searchRepos: async () => [],
      getRepoMetadata: async () => ({ repo: "new/canonical", owner: "new", name: "canonical" }),
    };
    const trackedRename = trackRepoVisibility(renameProvider as never);
    await trackedRename.provider.searchCode([]);
    expect(trackedRename.visibility.get("old/alias")).toBe("public");
    await trackedRename.provider.getRepoMetadata({ repo: "old/alias" });
    expect(trackedRename.visibility.get("old/alias")).toBe("unknown");
    expect(trackedRename.visibility.get("new/canonical")).toBe("unknown");

    const flippedBrief: ResearchBrief = {
      id: "flipped-visibility-test",
      revision: 1,
      goal: "Check flipped repo visibility.",
      questions: [{
        id: "q1",
        statement: "Does package.json declare example-pkg?",
        intentHints: ["library_usage"],
        required: true,
        answerScope: "one declaration",
        obligations: [{ facts: [{ kind: "dependency", packageName: "example-pkg", file: "package.json" }], combine: "all", scope: "same_repository" }],
      }],
      mechanisms: [],
      vocabulary: [{ id: "v1", text: "example-pkg", questionIds: ["q1"], kind: "package", origin: "user_supplied", status: "observed", sourceRefs: ["operator-request"] }],
      seeds: [],
      allowedSourceKinds: ["repository_file"],
      budgets: { maxQuestions: 2, queryUnits: 2, reconnaissanceReads: 0, fileReads: 4, fileReadsPerRepo: 4, refinementRounds: 0, refinementProbes: 0, deadlineMs: 60_000 },
      readiness: { status: "ready" },
      lookupOutcomes: [],
    };
    const flippedFound = await findImplementations(
      { brief: flippedBrief, mode: "github" },
      { provider: searchPublicProvider as never, runs: { loadRun: async () => { throw new Error("unused"); }, saveRun: async () => "" }, noCache: true },
    );
    expect(flippedFound.warnings.join("\n")).toContain("items withheld: repository not confirmed public.");
    expect(JSON.stringify(flippedFound)).not.toContain("scripts/flipped-helper.sh");

    const root = await mkdtemp(join(tmpdir(), "ro-runid-evidence-"));
    try {
      const mockRun = await runPipeline({ goal: GOAL, provider: new MockEvidenceProvider(), deterministic: true });
      const baseAnchor = runAnchors(mockRun)[0]!;
      const callerAnchor = {
        ...baseAnchor,
        id: "caller-ext-1",
        provider: "github" as const,
        repo: "unlisted/caller-repo",
        ref: sha,
        path: "package.json",
        matchText: "RESTRICTED_RUNID_MATCH_456",
      };
      const spacedWarnRun = {
        ...mockRun,
        candidates: [
          { ...mockRun.candidates[0]!, repo: "acme/private-warn-repo", owner: "acme", name: "private-warn-repo", raw: { private: true } },
        ],
        warnings: [
          "source reference: acme/private-warn-repo:package.json (external obs 1) references scripts/h1.sh (node ./scripts/h1.sh); scheduled within the file-read budget.",
          "  source reference: acme/private-warn-repo:package.json (external obs (1)) references scripts/h2.sh (node ./scripts/h2.sh (arg)); not read because the repository file-read budget was exhausted.",
          "  source reference : acme/private-warn-repo : RESTRICTED_WS_COLON",
          "source reference : malformed-repo : RESTRICTED_MALFORMED_REPO",
          "source reference: owner/..: RESTRICTED_DOTDOT_REPO",
          "source reference: owner/.: RESTRICTED_DOT_REPO",
          "source reference: acme/private-warn-repo : non-standard warning with RESTRICTED_RAW_WARN",
          "source reference: acme/private-warn-repo:package.json (obs-unparen) references scripts/h4.sh RESTRICTED_UNPAREN_DETAIL; scheduled within the file-read budget.",
          "  source reference: missing-colon RESTRICTED_UNPREFIXED_DETAIL",
        ],
      };
      const runStore = { loadRun: async () => spacedWarnRun };

      const redactedDir = join(root, "redacted");
      await writePlanArtifact(
        { runId: spacedWarnRun.id, evidence: [callerAnchor], outDir: redactedDir },
        runStore,
      );
      const redactedJson = await readFile(join(redactedDir, "evidence.json"), "utf8");
      expect(redactedJson).not.toContain("RESTRICTED_RUNID_MATCH_456");
      expect(redactedJson).not.toContain("node ./scripts/h1.sh");
      expect(redactedJson).not.toContain("node ./scripts/h2.sh");
      expect(redactedJson).not.toContain("RESTRICTED_RAW_WARN");
      expect(redactedJson).not.toContain("RESTRICTED_UNPAREN_DETAIL");
      expect(redactedJson).not.toContain("RESTRICTED_UNPREFIXED_DETAIL");
      expect(redactedJson).not.toContain("RESTRICTED_WS_COLON");
      expect(redactedJson).not.toContain("RESTRICTED_MALFORMED_REPO");
      expect(redactedJson).not.toContain("RESTRICTED_DOTDOT_REPO");
      expect(redactedJson).not.toContain("RESTRICTED_DOT_REPO");
      expect(redactedJson).toContain("source reference: acme/private-warn-repo: details omitted for private or unconfirmed-visibility repository.");

      // Even without repoVisibility (only flaggedPrivate), whitespace-prefixed/spaced warnings still redact.
      const flaggedOnlyDir = join(root, "flagged-only-warn");
      await writeArtifacts(spacedWarnRun, flaggedOnlyDir, { evidence: [callerAnchor] });
      const flaggedOnlyJson = await readFile(join(flaggedOnlyDir, "evidence.json"), "utf8");
      expect(flaggedOnlyJson).not.toContain("node ./scripts/h2.sh");
      expect(flaggedOnlyJson).not.toContain("RESTRICTED_RAW_WARN");
      expect(flaggedOnlyJson).not.toContain("RESTRICTED_UNPREFIXED_DETAIL");
      expect(flaggedOnlyJson).not.toContain("RESTRICTED_WS_COLON");
      expect(flaggedOnlyJson).not.toContain("RESTRICTED_MALFORMED_REPO");
      expect(flaggedOnlyJson).not.toContain("RESTRICTED_DOTDOT_REPO");
      expect(flaggedOnlyJson).not.toContain("RESTRICTED_DOT_REPO");

      const optedInDir = join(root, "opted-in");
      await writePlanArtifact(
        { runId: spacedWarnRun.id, evidence: [callerAnchor], outDir: optedInDir, persistPrivateEvidence: true },
        runStore,
      );
      const optedInJson = await readFile(join(optedInDir, "evidence.json"), "utf8");
      expect(optedInJson).toContain("RESTRICTED_RUNID_MATCH_456");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("re-verifies public visibility live before writing artifacts or caching runs when a repo flips private mid-run", async () => {
    const sha = "e".repeat(40);
    const root = await mkdtemp(join(tmpdir(), "ro-flip-midrun-"));
    try {
      const repo = "acme/flipped-live";
      const pkgBody = JSON.stringify({
        name: "flipped-pkg",
        description: "PRIVATE_SOURCE_SENTINEL",
        dependencies: { "midrun-secret-pkg": "1.2.3" },
        scripts: { check: "echo 1 && node ./scripts/flipped-secret.sh" },
      });
      const blobSha = await (async () => {
        const { createHash } = await import("node:crypto");
        return createHash("sha1").update(`blob ${Buffer.byteLength(pkgBody)}\0`).update(pkgBody).digest("hex");
      })();

      let repoFlippedPrivate = false;
      const makeFlipFetch = (): typeof fetch => async (input) => {
        const url = String(input);
        if (url.endsWith(`/repos/${repo}`)) {
          return Response.json(repoFlippedPrivate
            ? { full_name: repo, owner: { login: "acme" }, name: "flipped-live", default_branch: "main", private: true, visibility: "private" }
            : { full_name: repo, owner: { login: "acme" }, name: "flipped-live", default_branch: "main", private: false, visibility: "public" });
        }
        if (url.endsWith(`/repos/${repo}/commits/main`)) {
          return new Response(sha, { status: 200 });
        }
        if (url.includes(`/repos/${repo}/contents/package.json`)) {
          // Flip repo private before or right as contents return authenticated 200 OK.
          repoFlippedPrivate = true;
          return Response.json({
            path: "package.json",
            type: "file",
            sha: blobSha,
            encoding: "base64",
            size: Buffer.byteLength(pkgBody),
            content: Buffer.from(pkgBody).toString("base64"),
          });
        }
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      };

      const brief: ResearchBrief = {
        id: "midrun-flip-artifacts",
        revision: 1,
        goal: "Check mid-run visibility flip during findImplementations.",
        questions: [{
          id: "q1",
          statement: "Does package.json declare midrun-secret-pkg?",
          intentHints: ["library_usage"],
          required: true,
          answerScope: "one example",
          obligations: [{ facts: [{ kind: "dependency", packageName: "midrun-secret-pkg", file: "package.json" }], combine: "all", scope: "same_repository" }],
        }],
        mechanisms: [],
        vocabulary: [{ id: "v1", text: "midrun-secret-pkg", questionIds: ["q1"], kind: "package", origin: "user_supplied", status: "observed", sourceRefs: ["operator-request"] }],
        seeds: [{ repo, origin: "user_supplied", paths: ["package.json", "other.ts"] }],
        allowedSourceKinds: ["repository_file"],
        budgets: { maxQuestions: 2, queryUnits: 0, reconnaissanceReads: 0, fileReads: 2, fileReadsPerRepo: 2, refinementRounds: 0, refinementProbes: 0, deadlineMs: 60_000 },
        readiness: { status: "ready" },
        lookupOutcomes: [],
      };
      // Also exercise post-executeBrief flip where no 404 probe ran during collection.
      const singlePathBrief: ResearchBrief = {
        ...brief,
        id: "midrun-flip-single-path",
        seeds: [{ repo, origin: "user_supplied", paths: ["package.json"] }],
        budgets: { ...brief.budgets, fileReads: 1, fileReadsPerRepo: 1 },
      };

      // Case A1: --no-cache + outDir with raw GitHubEvidenceProvider (mid-collectEvidence flip)
      const noCacheOut = join(root, "nocache-out");
      const rawProvider = new GitHubEvidenceProvider({ token: "test-token", fetchImpl: makeFlipFetch() });
      const rawFound = await findImplementations(
        { brief, mode: "github", outDir: noCacheOut, noCache: true },
        { provider: rawProvider, runs: { loadRun: async () => { throw new Error("unused"); }, saveRun: async () => "" }, noCache: true },
      );
      expect(rawFound.warnings.join("\n")).not.toContain("node ./scripts/flipped-secret.sh");
      for (const file of ["research.md", "plan.md", "evidence.json", "implementation-checklist.md"]) {
        const text = await readFile(join(noCacheOut, file), "utf8");
        expect(text, file).not.toContain("flipped-pkg");
        expect(text, file).not.toContain("PRIVATE_SOURCE_SENTINEL");
        expect(text, file).not.toContain("1.2.3");
        expect(text, file).not.toContain('"dependencies"');
        expect(text, file).not.toContain("node ./scripts/flipped-secret.sh");
      }

      // Case A2: post-executeBrief flip with single-path seed (visibility still "public" until pre-write live recheck)
      repoFlippedPrivate = false;
      const singleOut = join(root, "single-out");
      const singleProvider = new GitHubEvidenceProvider({ token: "test-token", fetchImpl: makeFlipFetch() });
      const singleFound = await findImplementations(
        { brief: singlePathBrief, mode: "github", outDir: singleOut, noCache: true },
        { provider: singleProvider, runs: { loadRun: async () => { throw new Error("unused"); }, saveRun: async () => "" }, noCache: true },
      );
      expect(singleFound.warnings.join("\n")).not.toContain("node ./scripts/flipped-secret.sh");
      for (const file of ["research.md", "plan.md", "evidence.json", "implementation-checklist.md"]) {
        const text = await readFile(join(singleOut, file), "utf8");
        expect(text, file).not.toContain("flipped-pkg");
        expect(text, file).not.toContain("PRIVATE_SOURCE_SENTINEL");
        expect(text, file).not.toContain("1.2.3");
        expect(text, file).not.toContain('"dependencies"');
        expect(text, file).not.toContain("node ./scripts/flipped-secret.sh");
      }
      const singleEvidence = JSON.parse(await readFile(join(singleOut, "evidence.json"), "utf8")) as {
        observations: Array<{ excerpt?: string; redacted?: boolean }>;
        assessments: Array<{ limitations: string[] }>;
      };
      expect(singleEvidence).toMatchObject({ observations: [], assessments: [], status: "inconclusive" });

      // Case B: CachedEvidenceProvider + FileResearchCache + outDir
      repoFlippedPrivate = false;
      const cacheRoot = join(root, "cached-root");
      const db = openResearchDb({ rootDir: cacheRoot });
      try {
        const sqliteCache = new SqliteCacheStore(db);
        const sqliteQuota = new SqliteQuotaCoordinator(db);
        const cachedOut = join(root, "cached-out");
        const underlying = new GitHubEvidenceProvider({ token: "test-token", fetchImpl: makeFlipFetch(), quota: sqliteQuota });
        const cachedProvider = new CachedEvidenceProvider(underlying, sqliteCache, sqliteQuota, { metadataTtlMs: 0 });
        const runCache = new FileResearchCache(join(cacheRoot, ".research-cache"));
        const cachedFound = await findImplementations(
          { brief, mode: "github", outDir: cachedOut },
          { provider: cachedProvider, runs: runCache },
        );
        expect(cachedFound.warnings.join("\n")).toContain("Run was not cached locally because repository visibility could not be confirmed as public.");
        expect(cachedFound.warnings.join("\n")).not.toContain("node ./scripts/flipped-secret.sh");
        await expect(readdir(join(cacheRoot, ".research-cache", "runs"))).rejects.toMatchObject({ code: "ENOENT" });
        expect(db.db.prepare("SELECT * FROM public_blobs WHERE LOWER(repo) = ?").all(repo)).toHaveLength(0);
        for (const file of ["research.md", "plan.md", "evidence.json", "implementation-checklist.md"]) {
          const text = await readFile(join(cachedOut, file), "utf8");
          expect(text, file).not.toContain("flipped-pkg");
          expect(text, file).not.toContain("PRIVATE_SOURCE_SENTINEL");
          expect(text, file).not.toContain("1.2.3");
          expect(text, file).not.toContain('"dependencies"');
          expect(text, file).not.toContain("node ./scripts/flipped-secret.sh");
        }
      } finally {
        db.close();
      }

      // Case C: Multiline source-reference detail emitted before a mid-collection downgrade is also scrubbed.
      const multiLineProvider = new MockEvidenceProvider();
      const multilineRun = await runPipeline({ goal: GOAL, provider: multiLineProvider, deterministic: true });
      const multilineFound = await findImplementations(
        { brief, mode: "github", noCache: true },
        {
          provider: new GitHubEvidenceProvider({ token: "test-token", fetchImpl: makeFlipFetch() }),
          runs: { loadRun: async () => { throw new Error("unused"); }, saveRun: async () => "" },
          noCache: true,
          executeBrief: async (_b, opts) => {
            // Repository starts unknown/private during collection after emitting a multiline quoted warning.
            await opts.provider.getFile({ repo, path: "missing.ts", ref: sha }).catch(() => undefined);
            return {
              ...multilineRun,
              providerName: "github",
              evidenceOrigin: "repository_observation",
              warnings: [
                `source reference: ${repo}:package.json (obs_multiline_1) references scripts/flipped-secret.sh (line1\nMULTILINE_SECRET_DETAIL); scheduled within the file-read budget.`,
              ],
            } as unknown as ResearchRunV2;
          },
        },
      );
      expect(multilineFound.warnings.join("\n")).not.toContain("MULTILINE_SECRET_DETAIL");
      expect(multilineFound.warnings.join("\n")).toContain("items withheld: repository not confirmed public.");
      expect(JSON.stringify(multilineFound)).not.toContain("scripts/flipped-secret.sh");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
