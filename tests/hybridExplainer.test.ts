import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { access } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DeepWikiExplainer,
  applyFreshnessPolicy,
} from "../src/adapters/DeepWikiExplainer.js";
import { DeepWikiOrientationExplainer } from "../src/adapters/deepwiki-mcp/index.js";
import {
  HybridRepoExplainer,
  verifyAnswerAgainstAnchors,
} from "../src/adapters/HybridRepoExplainer.js";
import { MockEvidenceProvider } from "../src/adapters/MockEvidenceProvider.js";
import type { EvidenceProvider } from "../src/adapters/EvidenceProvider.js";
import { collectEvidence } from "../src/core/collectEvidence.js";
import { normalizeFeatureSpec } from "../src/core/normalizeFeatureSpec.js";
import { scoreCandidate } from "../src/core/scoreCandidate.js";
import { explainRepoPattern } from "../src/mcp/tools/explainRepoPattern.js";
import { syntheticCases } from "./fixtures/research-integrity/synthetic-cases.js";

const GOAL = "Build a Next.js + Convex app with email magic links via Resend.";
const REPO = "headcodecms/headcodecms";
const NOW = () => new Date("2026-07-06T00:00:00.000Z");
const spec = normalizeFeatureSpec(GOAL);

function syntheticSpec(signal: string) {
  return normalizeFeatureSpec(`Research whether ${signal} is configured.`, {
    goalKind: "research",
    requiredConcepts: [signal],
    proofRequirements: [
      {
        key: "behavior_proof",
        description: `Configuration of ${signal}`,
        required: true,
        signals: [signal],
      },
    ],
  });
}

function syntheticAnchor(signal: string, proofLevel: "proved" | "partial" = "proved") {
  return {
    id: "synthetic_anchor",
    provider: "mock",
    repo: "synthetic/example",
    path: "src/coverage.ts",
    role: "behavior_proof",
    proofLevel,
    matchedSignal: signal,
    matchText: `${signal} is configured`,
    startLine: 1,
    endLine: 1,
  } as const;
}

/** Fake fetch for the DeepWiki HEAD probe. */
function fakeFetch(status: number, lastModified?: string): typeof fetch {
  return (async () =>
    new Response(null, {
      status,
      headers: lastModified ? { "last-modified": lastModified } : {},
    })) as unknown as typeof fetch;
}

const answerWithSignals = async (_repo: string, question: string) =>
  `For "${question}": the repo wires convexAuth with the Resend provider in convex/auth.ts.`;

const closeServers: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(closeServers.splice(0).map((close) => close()));
});

describe("DeepWiki freshness metadata (docs/05)", () => {
  it("collects lastIndexedAt from the last-modified header and stays fresh inside the window", async () => {
    const explainer = new DeepWikiExplainer({
      askQuestion: answerWithSignals,
      getVisibility: () => "public",
      fetchImpl: fakeFetch(200, "Sat, 20 Jun 2026 00:00:00 GMT"),
      now: NOW,
    });
    const capability = await explainer.canExplain({ repo: REPO });
    expect(capability.available).toBe(true);
    expect(capability.lastIndexedAt).toBe("2026-06-20T00:00:00.000Z");
    expect(capability.stale).toBe(false);
  });

  it("marks the index stale when older than maxAgeDays", async () => {
    const explainer = new DeepWikiExplainer({
      askQuestion: answerWithSignals,
      getVisibility: () => "public",
      fetchImpl: fakeFetch(200, "Wed, 01 Apr 2026 00:00:00 GMT"),
      maxAgeDays: 30,
      now: NOW,
    });
    const capability = await explainer.canExplain({ repo: REPO });
    expect(capability.stale).toBe(true);
    expect(capability.reason).toMatch(/day\(s\) old/);
  });

  it("prefers the injected getFreshness bridge over HTTP headers", async () => {
    const explainer = new DeepWikiExplainer({
      askQuestion: answerWithSignals,
      getVisibility: () => "public",
      fetchImpl: fakeFetch(200, "Wed, 01 Apr 2026 00:00:00 GMT"),
      getFreshness: async () => ({
        lastIndexedAt: "2026-07-01T00:00:00.000Z",
        indexedCommit: "abc1234",
      }),
      now: NOW,
    });
    const capability = await explainer.canExplain({ repo: REPO });
    expect(capability.lastIndexedAt).toBe("2026-07-01T00:00:00.000Z");
    expect(capability.indexedCommit).toBe("abc1234");
    expect(capability.stale).toBe(false);
  });

  it("explain applies the per-call freshnessPolicy (maxAgeDays + requireCommitCheck)", async () => {
    const explainer = new DeepWikiExplainer({
      askQuestion: answerWithSignals,
      getVisibility: () => "public",
      fetchImpl: fakeFetch(200, "Sat, 20 Jun 2026 00:00:00 GMT"),
      now: NOW,
    });
    const strict = await explainer.explain({
      repo: { repo: REPO },
      feature: spec,
      questions: ["Where is the provider configured?"],
      freshnessPolicy: { maxAgeDays: 7 },
    });
    expect(strict.freshness?.stale).toBe(true);
    expect(strict.warnings.some((w) => w.includes("stale"))).toBe(true);
    // Raw DeepWiki answers stay unverified enrichment.
    expect(strict.answers.every((a) => a.verified === false)).toBe(true);

    const commitCheck = await explainer.explain({
      repo: { repo: REPO },
      feature: spec,
      questions: ["Where is the provider configured?"],
      freshnessPolicy: { requireCommitCheck: true },
    });
    expect(commitCheck.freshness?.stale).toBe(true);
    expect(commitCheck.freshness?.reason).toMatch(/indexed-commit check/);
  });

  it("applyFreshnessPolicy only escalates toward stale", () => {
    const fresh = { provider: "deepwiki", available: true, lastIndexedAt: "2026-07-01T00:00:00.000Z" };
    expect(applyFreshnessPolicy(fresh, { maxAgeDays: 30 }, NOW).stale).toBe(false);
    const alreadyStale = { ...fresh, stale: true, reason: "known stale" };
    const result = applyFreshnessPolicy(alreadyStale, { maxAgeDays: 3650 }, NOW);
    expect(result.stale).toBe(true);
    expect(result.reason).toBe("known stale");
  });
});

describe("hybrid source selection", () => {
  it("reads Python workflow and ecosystem configuration before dotfile/tree order under a tight cap", async () => {
    const reads: string[] = [];
    const provider = {
      name: "mock",
      getRepoMetadata: async () => ({ repo: REPO, owner: "headcodecms", name: "headcodecms", defaultBranch: "main" }),
      getRepoTree: async () => ({
        repo: REPO,
        paths: [".gitignore", "src/lint.py", "ruff.toml", ".github/workflows/lint.yml", "pyproject.toml"],
      }),
      getFile: async ({ repo, path }: { repo: string; path: string }) => {
        reads.push(path);
        return { provider: "mock", repo, path, content: "ruff = true" };
      },
    } as unknown as EvidenceProvider;
    const hybrid = new HybridRepoExplainer({ provider, maxFiles: 3 });
    await hybrid.explain({
      repo: { repo: REPO },
      feature: normalizeFeatureSpec("Research Python Ruff CI configuration", { stack: ["Python"] }),
      questions: ["How is Ruff configured?"],
    });

    expect(reads).toEqual(["ruff.toml", ".github/workflows/lint.yml", "pyproject.toml"]);
  });
});

describe("HybridRepoExplainer (DeepWiki explains, exact evidence verifies)", () => {
  // flips in Phase 1: Keywords only in the question cannot verify an answer.
  it("does not verify unrelated prose from a keyword that appears only in the question", () => {
    const fixture = syntheticCases.questionOnlyKeyword;
    const signal = fixture.anchorSignal;
    const answer = verifyAnswerAgainstAnchors(
      {
        question: fixture.question,
        answer: fixture.answer,
        evidence: [],
        confidence: 0.2,
        verified: false,
      },
      syntheticSpec(signal),
      [syntheticAnchor(signal)],
    );

    expect(answer.verified).toBe(false);
    expect(answer.confidence).toBeUndefined();
    expect("confidence" in answer).toBe(false);
  });

  // flips in Phase 1: Fallback explanations identify unanswered questions even when observations exist.
  it("does not mark every fallback answer verified because one unrelated anchor is proved", async () => {
    const fixture = syntheticCases.fallbackAnswers;
    const provider = {
      name: "mock",
      getFile: async ({ repo, path }: { repo: string; path: string }) => ({
        provider: "mock" as const,
        repo,
        path,
        content: fixture.anchorText,
      }),
    } as unknown as EvidenceProvider;
    const hybrid = new HybridRepoExplainer({
      provider,
      resolveCandidate: async () => ({
        repo: REPO,
        owner: "headcodecms",
        name: "headcodecms",
        defaultBranch: "main",
        discoveredBy: [],
        matchedPaths: ["src/coverage.ts"],
        candidateSignals: [],
      }),
    });

    const output = await hybrid.explain({
      repo: { repo: REPO },
      feature: syntheticSpec(fixture.anchorSignal),
      questions: [...fixture.questions],
    });

    expect(output.anchors.some((anchor) => anchor.supportMethod === "exact_source_quotation")).toBe(true);
    expect(output.answers.every((answer) => answer.verified === false)).toBe(true);
  });

  // flips in Phase 1: A supported sentence plus an unsupported sentence does not yield a verified answer.
  it("does not blanket verify an answer containing a supported and an invented sentence", () => {
    const fixture = syntheticCases.supportedAndInvented;
    const answer = verifyAnswerAgainstAnchors(
      {
        question: fixture.question,
        answer: fixture.answer,
        evidence: [],
        confidence: 0.4,
        verified: false,
      },
      syntheticSpec(fixture.anchorSignal),
      [syntheticAnchor(fixture.anchorSignal)],
    );

    expect(answer.verified).toBe(false);
  });

  // flips in Phase 1: Caller-provided proof/confidence flags cannot restore verification.
  it("does not trust caller-supplied proof and verified flags on imported anchors", () => {
    const fixture = syntheticCases.importedProofFlags;
    const anchor = fixture.importedAnchor as unknown as Parameters<
      typeof verifyAnswerAgainstAnchors
    >[2][number];
    const answer = verifyAnswerAgainstAnchors(
      {
        question: fixture.question,
        answer: fixture.answer,
        evidence: [anchor],
        confidence: 0.2,
        verified: true,
      },
      syntheticSpec(fixture.anchorSignal),
      [anchor],
    );

    expect(answer.verified).toBe(false);
    expect(answer.confidence).toBeUndefined();
    expect("confidence" in answer).toBe(false);
  });

  it("keeps enrichment answers unverified even when exact quotations are available", async () => {
    const provider = new MockEvidenceProvider();
    const deepwiki = new DeepWikiExplainer({
      askQuestion: async (_repo, question) =>
        question.includes("unrelated")
          ? "This claim mentions no proved implementation signal at all."
          : `The repo wires convexAuth with the Resend provider, and the client calls useAuthActions.`,
      getVisibility: () => "public",
      fetchImpl: fakeFetch(200, "Wed, 01 Jul 2026 00:00:00 GMT"),
      now: NOW,
    });
    const hybrid = new HybridRepoExplainer({ provider, explainer: deepwiki, now: NOW });

    const out = await hybrid.explain({
      repo: { repo: REPO },
      feature: spec,
      questions: ["How is the email provider wired?", "Something unrelated?"],
    });

    expect(out.provider).toBe("hybrid");
    expect(out.freshness?.stale).toBe(false);

    const [verified, unverified] = out.answers;
    // Source quotations support only "this source states X" in Phase 1, not free prose.
    expect(verified!.verified).toBe(false);
    expect(verified!.evidence).toEqual([]);
    expect(out.anchors?.some((a) => a.supportMethod === "exact_source_quotation")).toBe(true);
    expect(verified!.confidence).toBeUndefined();
    expect("confidence" in verified!).toBe(false);

    // Claims that no proved anchor backs stay unverified — never guessed.
    expect(unverified!.verified).toBe(false);
    expect(out.warnings.some((w) => w.includes("Hybrid verification: 0/2"))).toBe(true);
  });

  it("falls back to the exact-evidence explainer when DeepWiki is stale", async () => {
    // Wrap the mock provider under a github name to assert fallback labeling.
    const mock = new MockEvidenceProvider();
    const provider = {
      name: "github",
      searchCode: mock.searchCode.bind(mock),
      searchRepos: mock.searchRepos.bind(mock),
      getRepoMetadata: mock.getRepoMetadata.bind(mock),
      getFile: mock.getFile.bind(mock),
      getRepoTree: mock.getRepoTree.bind(mock),
    } as unknown as EvidenceProvider;

    const deepwiki = new DeepWikiExplainer({
      askQuestion: async () => {
        throw new Error("stale DeepWiki must not be asked when fallbackWhenStale is set");
      },
      getVisibility: () => "public",
      fetchImpl: fakeFetch(200, "Wed, 01 Apr 2026 00:00:00 GMT"),
      now: NOW,
    });
    const hybrid = new HybridRepoExplainer({ provider, explainer: deepwiki, now: NOW });

    const out = await hybrid.explain({
      repo: { repo: REPO },
      feature: spec,
      questions: ["How is the email provider wired?"],
    });

    expect(out.provider).toBe("github-fallback");
    expect(out.freshness?.stale).toBe(true);
    expect(out.warnings.some((w) => w.includes("exact-evidence fallback"))).toBe(true);
    // A source excerpt alone does not establish the free-form fallback answer.
    expect(out.answers[0]!.verified).toBe(false);
    expect(out.answers[0]!.evidence.length).toBeGreaterThan(0);
  });

  it("falls back when DeepWiki is unavailable (HTTP error)", async () => {
    const provider = new MockEvidenceProvider();
    const deepwiki = new DeepWikiExplainer({
      askQuestion: answerWithSignals,
      getVisibility: () => "public",
      fetchImpl: fakeFetch(404),
      now: NOW,
    });
    const hybrid = new HybridRepoExplainer({ provider, explainer: deepwiki, now: NOW });
    const out = await hybrid.explain({
      repo: { repo: REPO },
      feature: spec,
      questions: ["How is the email provider wired?"],
    });
    expect(out.provider).toBe("mock"); // fallback labeled by the evidence provider
    expect(out.warnings.some((w) => w.includes("unavailable"))).toBe(true);
    expect(out.answers[0]!.verified).toBe(false);
  });

  it("verifyAnswerAgainstAnchors never verifies from docs-only (partial) anchors", async () => {
    const provider = new MockEvidenceProvider();
    const docsCandidate = (await provider.getCandidates()).find(
      (c) => c.repo === "justinwlin/convex-magic-link-authentication",
    )!;
    const { anchors } = await collectEvidence(provider, spec, docsCandidate);
    expect(anchors.length).toBeGreaterThan(0);
    expect(anchors.every((a) => a.proofLevel !== "proved")).toBe(true);

    const verified = verifyAnswerAgainstAnchors(
      {
        question: "q",
        answer: "The repo wires convexAuth with the Resend provider.",
        evidence: [],
        confidence: 0.5,
        verified: false,
      },
      spec,
      anchors,
    );
    expect(verified.verified).toBe(false);
  });

  it("verifyAnswerAgainstAnchors omits confidence even when supplied on input", () => {
    const omitted = verifyAnswerAgainstAnchors(
      { question: "q", answer: "a", evidence: [], verified: false },
      spec,
      [],
    );
    expect(omitted.confidence).toBeUndefined();
    expect("confidence" in omitted).toBe(false);

    const stripped = verifyAnswerAgainstAnchors(
      { question: "q", answer: "a", evidence: [], confidence: 0.9, verified: false },
      spec,
      [],
    );
    expect(stripped.confidence).toBeUndefined();
    expect("confidence" in stripped).toBe(false);
  });

  it("strips upstream behavior_proof roles on enrichment citations so they cannot earn research proof score", async () => {
    const sha = "c".repeat(40);
    const quote = "export const featureFlag = true;";
    const provider = {
      name: "github",
      getFile: async (input: { repo: string; path: string; ref?: string }) => ({
        ...input,
        provider: "github" as const,
        resolvedRevision: sha,
        readStatus: "complete" as const,
        content: quote + "\n",
      }),
    } as unknown as EvidenceProvider;

    const { endpoint } = await (async () => {
      const server = createServer(async (incoming, response: ServerResponse) => {
        let body = "";
        for await (const chunk of incoming) body += chunk.toString();
        const parsed = body ? (JSON.parse(body) as { id?: number; method: string; params?: { name: string } }) : undefined;
        if (parsed?.method === "initialize") {
          response.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { protocolVersion: "2025-03-26" } }),
          );
        } else if (parsed?.method === "notifications/initialized") {
          response.writeHead(202).end();
        } else if (incoming.method === "DELETE") {
          response.writeHead(200).end();
        } else if (parsed?.params?.name === "read_wiki_structure") {
          response.writeHead(500).end();
        } else if (parsed?.params?.name === "read_wiki_contents") {
          response.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { content: [{ type: "text", text: "Overview" }] } }),
          );
        } else {
          response.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed?.id,
              result: {
                structuredContent: {
                  result: "Feature flag is configured.",
                  citations: [
                    {
                      repo: "example/invalid repo",
                      path: "src/flag.ts",
                      ref: sha,
                      startLine: 1,
                      endLine: 1,
                      matchText: quote,
                      role: "behavior_proof",
                    },
                    {
                      path: "src/flag.ts",
                      ref: sha,
                      startLine: 1,
                      endLine: 1,
                      matchText: quote,
                      role: "behavior_proof",
                    },
                  ],
                },
              },
            }),
          );
        }
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      closeServers.push(() => new Promise((done, reject) => {
        server.close((error) => (error ? reject(error) : done()));
        server.closeAllConnections();
      }));
      return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
    })();

    const deepwiki = new DeepWikiOrientationExplainer({ endpoint, getVisibility: () => "public" });
    const researchSpec = normalizeFeatureSpec("Research featureFlag behavior", {
      goalKind: "research",
      proofRequirements: [{ key: "behavior_proof", description: "Check featureFlag", signals: ["never-matched-signal"], required: true }],
    });
    const candidate = { repo: REPO, owner: "headcodecms", name: "headcodecms", matchedPaths: ["src/flag.ts"], discoveredBy: [], candidateSignals: [] };
    const hybrid = new HybridRepoExplainer({
      provider,
      explainer: deepwiki,
      resolveCandidate: async () => candidate,
    });

    const out = await hybrid.explain({ repo: { repo: REPO, ref: sha, visibility: "public" }, feature: researchSpec, questions: ["How?"] });
    expect(out.provider).toBe("hybrid");
    expect(out.answers[0]?.evidence).toHaveLength(1);
    expect(out.answers[0]?.evidence[0]).toMatchObject({ role: "deepwiki_citation", verified: true });
    expect(out.anchors.some((anchor) => anchor.role === "behavior_proof")).toBe(false);

    const scored = scoreCandidate(researchSpec, candidate, out.anchors);
    expect(scored.positiveSignals.some((signal) => signal.key === "behavior_proof")).toBe(false);

    // A bare candidate with only a DeepWiki citation retains the no_exact_evidence penalty (score 0.00).
    const bareCandidate = { repo: REPO, owner: "headcodecms", name: "headcodecms", matchedPaths: [], discoveredBy: [], candidateSignals: [] };
    const bareScored = scoreCandidate(researchSpec, bareCandidate, out.anchors);
    expect(bareScored.negativeSignals.some((signal) => signal.key === "no_exact_evidence")).toBe(true);
    expect(bareScored.score).toBe(0);
  });
});

describe("research.explainRepoPattern (hybrid MCP tool)", () => {
  it("stays offline on the exact-evidence flow in mock mode without bridge warnings", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const output = await explainRepoPattern({
      featureSpec: spec,
      repos: [REPO],
      preferDeepWiki: true,
    });
    expect(output.explanations).toHaveLength(1);
    const explanation = output.explanations[0]!;
    expect(explanation.source).toBe("mock");
    expect(explanation.answers.every((a) => !a.verified)).toBe(true);
    expect(explanation.evidencePolicyVersion).toBe("phase1_exact_quotation_v1");
    expect(explanation.implementationMap.files).toEqual([]);
    expect(output.warnings.some((w) => w.includes("RESEARCH_DEEPWIKI_BRIDGE") || w.includes("DeepWiki bridge not configured"))).toBe(
      false,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails fast with a structured error in github mode when unauthenticated", async () => {
    vi.stubEnv("PATH", "");
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "");
    await expect(
      explainRepoPattern({ featureSpec: spec, repos: [REPO], mode: "github" }),
    ).rejects.toMatchObject({ code: "provider_not_configured" });
  });

  it("rejects removed octocode mode on explainRepoPattern", async () => {
    await expect(
      explainRepoPattern({ featureSpec: spec, repos: [REPO], mode: "octocode" as never }),
    ).rejects.toThrow();
  });

  it("blocks private and unknown repos from DeepWiki before any fetch or bridge call", async () => {
    const fetchMock = vi.fn(fakeFetch(200, "Wed, 01 Jul 2026 00:00:00 GMT"));
    const askMock = vi.fn(answerWithSignals);
    const closed = new DeepWikiExplainer({
      askQuestion: askMock,
      fetchImpl: fetchMock as unknown as typeof fetch,
      getVisibility: ({ repo }) => (repo === "private/repo" ? "private" : "unknown"),
    });
    expect(await closed.canExplain({ repo: "private/repo" })).toMatchObject({ available: false });
    await expect(closed.explain({
      repo: { repo: "private/repo", visibility: "public" },
      feature: spec,
      questions: ["How?"],
    })).rejects.toMatchObject({ code: "access_denied" });
    await expect(closed.explain({
      repo: { repo: "unknown/repo" },
      feature: spec,
      questions: ["How?"],
    })).rejects.toMatchObject({ code: "access_denied" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(askMock).not.toHaveBeenCalled();

    const refused = new DeepWikiExplainer({
      askQuestion: askMock,
      allowPrivate: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: NOW,
    } as never);
    await expect(refused.canExplain({ repo: "private/repo", private: true })).resolves.toMatchObject({ available: false });
    await expect(
      refused.explain({
        repo: { repo: "private/repo", private: true },
        feature: spec,
        questions: ["How?"],
      }),
    ).rejects.toMatchObject({ code: "access_denied" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(askMock).not.toHaveBeenCalled();
  });

  it("enforces the public-only gate on explainRepoPattern even when an injected deepwikiExplainer is supplied", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const sha = "a".repeat(40);
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/repos/private/secret")) {
        return Response.json({
          full_name: "private/secret",
          owner: { login: "private" },
          name: "secret",
          default_branch: "main",
          private: true,
        });
      }
      if (url.endsWith("/repos/private/secret/commits/main")) return new Response(sha, { status: 200 });
      if (url.includes("/repos/private/secret/git/trees/")) return Response.json({ tree: [], truncated: false });
      return new Response("not found", { status: 404 });
    };
    const injectedExplainer = {
      canExplain: vi.fn(async () => ({ provider: "deepwiki", available: true })),
      explain: vi.fn(async () => ({ provider: "deepwiki" as const, repo: "private/secret", answers: [], warnings: [] })),
    };
    const out = await explainRepoPattern(
      { featureSpec: spec, repos: ["private/secret"], mode: "github", preferDeepWiki: true },
      { noCache: true, fetchImpl, deepwikiExplainer: injectedExplainer },
    );
    expect(out.explanations[0]?.source).toBe("github_fallback");
    expect(injectedExplainer.canExplain).not.toHaveBeenCalled();
    expect(injectedExplainer.explain).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gates explainRepoPattern DeepWiki calls via provider metadata", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const sha = "a".repeat(40);
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/repos/private/secret")) {
        return Response.json({
          full_name: "private/secret",
          owner: { login: "private" },
          name: "secret",
          default_branch: "main",
          private: true,
        });
      }
      if (url.endsWith("/repos/private/secret/commits/main")) {
        return new Response(sha, { status: 200 });
      }
      if (url.includes("/repos/private/secret/git/trees/")) {
        return Response.json({ tree: [], truncated: false });
      }
      return new Response("not found", { status: 404 });
    };
    const output = await explainRepoPattern({
      featureSpec: spec,
      repos: ["private/secret", "unknown/missing"],
      mode: "github",
      preferDeepWiki: true,
    }, { noCache: true, fetchImpl });
    expect(output.explanations).toHaveLength(2);
    expect(output.explanations[0]!.source).toBe("github_fallback");
    expect(output.explanations[1]!.source).toBe("github_fallback");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("routes explainRepoPattern through DeepWikiOrientationExplainer for confirmed public repos", async () => {
    const mcpCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
    const server = createServer(async (incoming, response: ServerResponse) => {
      let body = "";
      for await (const chunk of incoming) body += chunk.toString();
      const parsed = body ? (JSON.parse(body) as { id?: number; method: string; params?: { name: string; arguments: Record<string, unknown> } }) : undefined;
      if (parsed?.method === "initialize") {
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { protocolVersion: "2025-03-26" } }),
        );
        return;
      }
      if (parsed?.method === "notifications/initialized") {
        response.writeHead(202).end();
        return;
      }
      if (incoming.method === "DELETE") {
        response.writeHead(200).end();
        return;
      }
      if (parsed?.params) {
        mcpCalls.push(parsed.params);
        const text =
          parsed.params.name === "ask_question"
            ? "Auth is configured in src/auth.ts."
            : "# Overview\n\nAuth lives in src/auth.ts.";
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { content: [{ type: "text", text }] } }),
        );
      }
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    closeServers.push(
      () =>
        new Promise((done, reject) => {
          server.close((error) => (error ? reject(error) : done()));
          server.closeAllConnections();
        }),
    );
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;

    const sha = "b".repeat(40);
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/repos/example/public-repo")) {
        return Response.json({
          full_name: "example/public-repo",
          owner: { login: "example" },
          name: "public-repo",
          default_branch: "main",
          private: false,
          visibility: "public",
        });
      }
      if (url.endsWith("/repos/example/public-repo/commits/main")) {
        return new Response(sha, { status: 200 });
      }
      if (url.includes("/repos/example/public-repo/git/trees/")) {
        return Response.json({ tree: [], truncated: false });
      }
      return new Response("not found", { status: 404 });
    };

    const output = await explainRepoPattern(
      {
        featureSpec: spec,
        repos: ["example/public-repo"],
        questions: ["How is auth wired?"],
        mode: "github",
        preferDeepWiki: true,
      },
      {
        noCache: true,
        fetchImpl,
        deepwikiExplainer: new DeepWikiOrientationExplainer({
          endpoint,
          getVisibility: () => "public",
        }),
      },
    );

    expect(output.explanations).toHaveLength(1);
    const explanation = output.explanations[0]!;
    expect(explanation.source).toBe("hybrid");
    expect(explanation.answers[0]).toMatchObject({
      question: "How is auth wired?",
      answer: "Auth is configured in src/auth.ts.",
      verified: false,
    });
    expect(explanation.answers[0]?.confidence).toBeUndefined();
    expect("confidence" in explanation.answers[0]!).toBe(false);
    expect(mcpCalls).toEqual(
      expect.arrayContaining([
        { name: "ask_question", arguments: { repoName: "example/public-repo", question: "How is auth wired?" } },
      ]),
    );
  });

  it("refuses saving explainRepoPattern runs to FileResearchCache when a repo flips private mid-run", async () => {
    const sha = "c".repeat(40);
    const cacheDir = mkdtempSync(join(tmpdir(), "ro-explain-flip-"));
    try {
      const server = createServer(async (incoming, response: ServerResponse) => {
        let body = "";
        for await (const chunk of incoming) body += chunk.toString();
        const parsed = body ? (JSON.parse(body) as { id?: number; method: string; params?: { name: string } }) : undefined;
        if (parsed?.method === "initialize") {
          response.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { protocolVersion: "2025-03-26" } }),
          );
          return;
        }
        if (parsed?.method === "notifications/initialized") {
          response.writeHead(202).end();
          return;
        }
        if (incoming.method === "DELETE") {
          response.writeHead(200).end();
          return;
        }
        if (parsed?.params) {
          response.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { content: [{ type: "text", text: "Auth orientation text." }] } }),
          );
        }
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      closeServers.push(
        () =>
          new Promise((done, reject) => {
            server.close((error) => (error ? reject(error) : done()));
            server.closeAllConnections();
          }),
      );
      const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;

      const srcContent = "export const midRunAuth = true;";
      const blobSha = createHash("sha1").update(`blob ${Buffer.byteLength(srcContent)}\0`).update(srcContent).digest("hex");
      let flippedPrivate = false;
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith("/repos/example/flipped-explain")) {
          return Response.json(flippedPrivate
            ? { full_name: "example/flipped-explain", owner: { login: "example" }, name: "flipped-explain", default_branch: "main", private: true, visibility: "private" }
            : { full_name: "example/flipped-explain", owner: { login: "example" }, name: "flipped-explain", default_branch: "main", private: false, visibility: "public" });
        }
        if (url.endsWith("/repos/example/flipped-explain/commits/main")) {
          return new Response(sha, { status: 200 });
        }
        if (url.includes("/repos/example/flipped-explain/git/trees/")) {
          flippedPrivate = true;
          return Response.json({ tree: [{ path: "src/auth.ts", type: "blob" }], truncated: false });
        }
        if (url.includes("/repos/example/flipped-explain/contents/src/auth.ts")) {
          return Response.json({
            path: "src/auth.ts",
            type: "file",
            sha: blobSha,
            encoding: "base64",
            size: Buffer.byteLength(srcContent),
            content: Buffer.from(srcContent).toString("base64"),
          });
        }
        return new Response("not found", { status: 404 });
      };

      const output = await explainRepoPattern(
        {
          featureSpec: spec,
          repos: ["example/flipped-explain"],
          questions: ["How is auth wired?"],
          mode: "github",
          preferDeepWiki: true,
        },
        {
          cacheDir,
          fetchImpl,
          deepwikiExplainer: new DeepWikiOrientationExplainer({
            endpoint,
            getVisibility: () => "public",
          }),
        },
      );
      expect(output.warnings.join("\n")).toContain("Run was not cached locally because repository visibility could not be confirmed as public.");
      await expect(access(join(cacheDir, "runs"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("forwards options.deepwikiEndpoint to the default DeepWikiOrientationExplainer instead of mcp.deepwiki.com", async () => {
    const mcpCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
    const server = createServer(async (incoming, response: ServerResponse) => {
      let body = "";
      for await (const chunk of incoming) body += chunk.toString();
      const parsed = body ? (JSON.parse(body) as { id?: number; method: string; params?: { name: string; arguments: Record<string, unknown> } }) : undefined;
      if (parsed?.method === "initialize") {
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { protocolVersion: "2025-03-26" } }),
        );
        return;
      }
      if (parsed?.method === "notifications/initialized") {
        response.writeHead(202).end();
        return;
      }
      if (incoming.method === "DELETE") {
        response.writeHead(200).end();
        return;
      }
      if (parsed?.params) {
        mcpCalls.push(parsed.params);
        const text =
          parsed.params.name === "ask_question"
            ? "Endpoint test answer."
            : "# Overview\n\nAuth lives in src/auth.ts.";
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { content: [{ type: "text", text }] } }),
        );
      }
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    closeServers.push(
      () =>
        new Promise((done, reject) => {
          server.close((error) => (error ? reject(error) : done()));
          server.closeAllConnections();
        }),
    );
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;

    const realFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith("https://mcp.deepwiki.com")) {
        throw new Error(`Unexpected DeepWiki call to hosted service: ${url}`);
      }
      return realFetch(input, init);
    }) as typeof fetch);

    const sha = "d".repeat(40);
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/repos/example/public-repo")) {
        return Response.json({
          full_name: "example/public-repo",
          owner: { login: "example" },
          name: "public-repo",
          default_branch: "main",
          private: false,
          visibility: "public",
        });
      }
      if (url.endsWith("/repos/example/public-repo/commits/main")) {
        return new Response(sha, { status: 200 });
      }
      if (url.includes("/repos/example/public-repo/git/trees/")) {
        return Response.json({ tree: [], truncated: false });
      }
      return new Response("not found", { status: 404 });
    };

    const output = await explainRepoPattern(
      {
        featureSpec: spec,
        repos: ["example/public-repo"],
        questions: ["How is auth wired?"],
        mode: "github",
        preferDeepWiki: true,
      },
      {
        noCache: true,
        fetchImpl,
        deepwikiEndpoint: endpoint,
      },
    );

    expect(requestedUrls.length).toBeGreaterThan(0);
    expect(requestedUrls.every((url) => url === endpoint)).toBe(true);
    expect(mcpCalls).toEqual(
      expect.arrayContaining([
        { name: "read_wiki_structure", arguments: { repoName: "example/public-repo" } },
        { name: "read_wiki_contents", arguments: { repoName: "example/public-repo" } },
        { name: "ask_question", arguments: { repoName: "example/public-repo", question: "How is auth wired?" } },
      ]),
    );
    expect(output.explanations[0]).toMatchObject({
      source: "hybrid",
      answers: [
        expect.objectContaining({
          question: "How is auth wired?",
          answer: "Endpoint test answer.",
          verified: false,
        }),
      ],
    });
    expect("confidence" in output.explanations[0]!.answers[0]!).toBe(false);
  });
});
