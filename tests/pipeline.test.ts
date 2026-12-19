import { decodeSync, safeDecode } from "../src/schemas/schemaHelpers.js";
import { describe, expect, it } from "vitest";
import { runAnchors, runPipeline } from "../src/core/pipeline.js";
import { MockEvidenceProvider } from "../src/adapters/MockEvidenceProvider.js";
import { GhGitHubEvidenceProvider } from "../src/adapters/github-gh/index.js";
import { GitHubEvidenceProvider } from "../src/adapters/GitHubEvidenceProvider.js";
import { DeepWikiExplainer } from "../src/adapters/DeepWikiExplainer.js";
import { ResearchError } from "../src/core/errors.js";
import { ResearchRunSchema } from "../src/schemas/index.js";
import { ResearchRunV2Schema } from "../src/schemas/index.js";
import { DEFAULT_BRIEF_BUDGETS } from "../src/schemas/researchBrief.js";
import { scoreRepos } from "../src/mcp/tools/scoreRepos.js";
import { findImplementations } from "../src/mcp/tools/findImplementations.js";
import { createServer } from "../src/mcp/server.js";

const GOAL = "Build a Next.js + Convex app with email magic links via Resend.";

describe("runPipeline (mock goal adapter)", () => {
  it("drafts a brief from the goal and proves candidates through the claim ledger", async () => {
    const run = await runPipeline({
      goal: GOAL,
      provider: new MockEvidenceProvider(),
      deterministic: true,
    });

    expect(() => decodeSync(ResearchRunSchema, run)).not.toThrow();
    expect(() => decodeSync(ResearchRunV2Schema, run)).not.toThrow();
    expect(run.featureSpec.featureKey).toBe("next-convex-magic-link-auth");
    // Goal words are alternative leads: one fact each under an "any" obligation.
    expect(run.brief?.questions[0]?.obligations[0]?.combine).toBe("any");
    expect(run.probesV2?.length).toBeGreaterThanOrEqual(1);
    expect(run.candidates.length).toBe(2);
    expect(run.scoredCandidates).toEqual([]);
    expect(run.selectedRepos).toContain("headcodecms/headcodecms");
    expect(run.outcome.status).toBe("complete");

    // Selected repos must carry exact evidence anchors (>= 3).
    const evidence = runAnchors(run);
    for (const repo of run.selectedRepos) {
      const anchors = evidence.filter((a) => a.repo === repo && a.supportMethod === "exact_source_quotation");
      expect(anchors.length, `quoted source observations for ${repo}`).toBeGreaterThanOrEqual(3);
    }
  });

  it("reports an unread candidate instead of guessing about it", async () => {
    const run = await runPipeline({
      goal: GOAL,
      provider: new MockEvidenceProvider(),
      deterministic: true,
      maxReposToProve: 1,
    });
    const unread = "justinwlin/convex-magic-link-authentication";
    expect(run.candidates.map((candidate) => candidate.repo)).toContain(unread);
    expect(run.candidateStates.find((state) => state.repo === unread)?.state).toBe("uninspected");
    expect(run.coverage[0]?.uninspectedCandidates).toContain(unread);
    // No claim is minted for a repository nobody read.
    expect(run.assessments.some((assessment) => assessment.subject.repo === unread)).toBe(false);
  });

  it("supports a goal-term quotation from one same-path observation and labels mock support synthetic", async () => {
    const run = await runPipeline({ goal: GOAL, provider: new MockEvidenceProvider(), deterministic: true });
    const claim = run.assessments.find((item) => item.status === "supported" && item.subject.repo === "headcodecms/headcodecms");
    expect(claim).toMatchObject({ status: "supported", evidenceOrigin: "synthetic", method: "exact_source_quotation", fact: { questionId: "q1", kind: "quotation" } });
    expect(claim?.requiredObservationIds).toHaveLength(1);
    const observation = run.observations.find((item) => item.id === claim?.requiredObservationIds[0]);
    expect(observation).toMatchObject({ repo: "headcodecms/headcodecms", kind: "repository_file", origin: "synthetic" });
  });

  it("requires outcomes and the budget ledger when a v2 run carries a brief", async () => {
    const run = await runPipeline({ goal: GOAL, provider: new MockEvidenceProvider(), deterministic: true });
    const brief = {
      id: "brief-1", revision: 1, goal: GOAL,
      questions: [{ id: "q1", statement: "Find an example", intentHints: ["implementation_behavior"], required: true,
        answerScope: "One example", obligations: [{ facts: [{ kind: "quotation", signals: ["convexAuth"] }], combine: "all", scope: "same_repository" }] }],
      mechanisms: [], vocabulary: [], seeds: [], allowedSourceKinds: ["repository_file"], budgets: DEFAULT_BRIEF_BUDGETS,
      readiness: { status: "needs_input", reasons: [{ code: "missing_vocabulary", detail: "Specify the package." }] }, lookupOutcomes: [],
    } as const;
    const budgetLedger = {
      limits: { maxQuestions: 6, queryUnits: 16, reconnaissanceReads: 4, fileReads: 48, fileReadsPerRepo: 12, refinementRounds: 1, refinementProbes: 4, deadlineMs: 60000 },
      consumed: { queryUnits: 0, rpcCount: 0, reconnaissanceReads: 0, fileReads: 0, fileReadsByRepo: {}, refinementRounds: 0, refinementProbes: 0 }, cancelled: false,
    };
    expect(safeDecode(ResearchRunV2Schema, { ...run, brief, probeOutcomes: [], budgetLedger })._tag).toBe("Success");
    expect(safeDecode(ResearchRunV2Schema, { ...run, brief, probeOutcomes: [], budgetLedger: undefined })._tag).toBe("Failure");
  });

  it("declares adapter search capabilities from the queries each adapter sends", () => {
    const mock = new MockEvidenceProvider().searchCapabilities();
    const github = new GitHubEvidenceProvider({ token: "test" }).searchCapabilities();
    const gh = new GhGitHubEvidenceProvider().searchCapabilities();
    expect(mock).toMatchObject({ codeSearch: true, repoSearch: true, supportedQualifiers: { codeSearch: [], repoSearch: [] }, batch: { codeSearch: true, repoSearch: false } });
    expect(github).toMatchObject({ codeSearch: true, repoSearch: true, revisionPinning: true, supportedQualifiers: { codeSearch: ["language", "path", "filename", "extension", "repo", "org"], repoSearch: ["language", "org"] }, batch: { codeSearch: false, repoSearch: false } });
    expect(gh).toMatchObject({ codeSearch: true, repoSearch: true, revisionPinning: true, supportedQualifiers: { codeSearch: ["language", "path", "filename", "extension", "repo", "org"], repoSearch: ["language", "org"] }, batch: { codeSearch: false, repoSearch: false } });
  });
});

describe("provider stubs (milestone 2)", () => {
  it("GitHub provider throws structured not-configured errors without a token", async () => {
    const savedGithub = process.env.GITHUB_TOKEN;
    const savedGh = process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    try {
      const provider = new GitHubEvidenceProvider({ token: undefined, getGhToken: () => undefined });
      expect(provider.configured).toBe(false);
      await expect(provider.searchCode([])).rejects.toMatchObject({
        name: "ResearchError",
        code: "provider_not_configured",
      });
    } finally {
      if (savedGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = savedGithub;
      if (savedGh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = savedGh;
    }
  });

  it("DeepWiki explainer reports unavailable instead of guessing", async () => {
    const explainer = new DeepWikiExplainer();
    const capability = await explainer.canExplain({ repo: "owner/repo" });
    expect(capability.available).toBe(false);
    expect(capability.reason).toBeTruthy();
    await expect(
      explainer.explain({
        repo: { repo: "owner/repo" },
        feature: (await runPipeline({ goal: GOAL, provider: new MockEvidenceProvider(), deterministic: true })).featureSpec,
        questions: ["Where is the provider configured?"],
      }),
    ).rejects.toMatchObject({ code: "provider_not_configured" });
  });
});

describe("MCP tools (milestone 3)", () => {
  it("research.findImplementations returns a full structured result in mock mode", async () => {
    const output = await findImplementations({ goal: GOAL, mode: "mock" });
    expect(output.brief?.id).toMatch(/^goal-/);
    expect(output.runId).toBe("run_mock_next_convex_magic_link_auth");
    expect(output.featureSpec.featureKey).toBe("next-convex-magic-link-auth");
    // Brief runs carry no legacy scores; the claim ledger says what each candidate established.
    expect(output.candidates.length).toBe(2);
    expect(output.scoredCandidates).toEqual([]);
    expect(output.selectedRepos.length).toBeGreaterThan(0);
    expect(output.evidence.length).toBeGreaterThanOrEqual(3);
  });

  it("research.scoreRepos summarizes accepted/rejected/needsMoreEvidence", async () => {
    const found = await findImplementations({ goal: GOAL, mode: "mock" });
    const output = await scoreRepos({
      featureSpec: found.featureSpec,
      candidates: found.candidates,
      evidence: found.evidence,
    });
    expect(output.scoredCandidates.length).toBe(2);
    // Inline MCP evidence is caller supplied and cannot mint current-policy support.
    expect(output.summary.accepted).toBe(0);
    expect(output.summary.accepted + output.summary.rejected + output.summary.needsMoreEvidence).toBe(2);
    expect(
      output.summary.accepted + output.summary.rejected + output.summary.needsMoreEvidence,
    ).toBe(2);
  });

  it("creates an MCP server exposing the research.* tools", () => {
    expect(() => createServer()).not.toThrow();
  });
});
