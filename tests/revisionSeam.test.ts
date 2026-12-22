import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitHubEvidenceProvider } from "../src/adapters/GitHubEvidenceProvider.js";
import { GhGitHubEvidenceProvider, type GhCommandRunner } from "../src/adapters/github-gh/index.js";
import { executeBrief } from "../src/core/brief/executeBrief.js";
import type { ResearchBrief } from "../src/schemas/researchBrief.js";
import type { SearchProbeV2 } from "../src/schemas/searchProbeV2.js";

const SHA = "feedfacefeedfacefeedfacefeedfacefeedface";
const budgets = {
  maxQuestions: 6,
  queryUnits: 16,
  reconnaissanceReads: 4,
  fileReads: 48,
  fileReadsPerRepo: 12,
  refinementRounds: 0,
  refinementProbes: 0,
  deadlineMs: 60_000,
};
const brief: ResearchBrief = {
  id: "pin",
  revision: 1,
  goal: "pin",
  mechanisms: [],
  vocabulary: [],
  seeds: [],
  allowedSourceKinds: ["repository_file"],
  budgets,
  readiness: { status: "ready" },
  lookupOutcomes: [],
  questions: [
    {
      id: "q1",
      statement: "uses alphaToken",
      intentHints: ["implementation_behavior"],
      required: true,
      answerScope: "one",
      obligations: [{ facts: [{ kind: "quotation", signals: ["alphaToken"], claimScope: "implemented" }], combine: "all", scope: "same_repository" }],
    },
  ],
};
const probe: SearchProbeV2 = {
  id: "p1",
  questionIds: ["q1"],
  mechanismIds: [],
  termIds: [],
  purpose: "discovery",
  intent: "q1",
  providerQuery: "alphaToken",
  providerArgs: { endpoint: "codeSearch" },
  expectedSourceKinds: ["repository_file"],
  expectedPaths: [],
  rationale: "t",
  alternativesLeftOpen: [],
  predecessorProbeIds: [],
};

describe("native SHA revision pinning", () => {
  const saved = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN };
  beforeEach(() => {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("pins reads and binds observations, anchors, and claims to SHA on GitHubEvidenceProvider", async () => {
    const requestedUrls: string[] = [];
    const content = "export const alphaToken = 1;";
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/search/code")) {
        return Response.json({ total_count: 1, incomplete_results: false, items: [{ repository: { full_name: "acme/lib", private: false }, path: "src/alpha.ts" }] });
      }
      if (url.includes("/search/repositories")) {
        return Response.json({ items: [{ full_name: "acme/lib", html_url: "https://github.com/acme/lib", private: false }] });
      }
      if (url.endsWith("/repos/acme/lib")) {
        return Response.json({ full_name: "acme/lib", owner: { login: "acme" }, name: "lib", default_branch: "main", html_url: "https://github.com/acme/lib", private: false });
      }
      if (url.endsWith("/repos/acme/lib/commits/main")) {
        return new Response(SHA, { status: 200, headers: { "content-type": "application/vnd.github.sha" } });
      }
      if (url.includes(`/repos/acme/lib/contents/src/alpha.ts?ref=${SHA}`)) {
        const bytes = Buffer.from(content);
        const sha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
        return Response.json({ path: "src/alpha.ts", sha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") });
      }
      return new Response("unexpected", { status: 404 });
    };

    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    expect(provider.searchCapabilities().revisionPinning).toBe(true);

    const run = await executeBrief(brief, {
      provider,
      validateBrief: (item) => ({ brief: item, issues: [] }),
      compileProbes: ((_b: unknown, _c: unknown, ledger: never) => ({ probes: [probe], failures: [], ledger })) as never,
    });

    expect(requestedUrls.some((url) => url.includes(`/contents/src/alpha.ts?ref=${SHA}`))).toBe(true);
    const files = run.observations.filter((item) => item.kind === "repository_file");
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((item) => item.revisionStatus === "immutable" && item.resolvedRevision === SHA)).toBe(true);
    expect(run.assessments[0]).toMatchObject({ status: "supported", subject: { repo: "acme/lib", revision: SHA } });
    expect(run.assessments[0]?.limitations.join(" ")).not.toContain("revision is unknown");
    expect(run.budgetLedger?.consumed.metadataCallBreakdown).toMatchObject({ revisionResolution: 1 });
    expect(run.observations.find((item) => item.anchor)?.anchor?.url).toContain(`/blob/${SHA}/`);
  });

  it("pins reads and binds observations, anchors, and claims to SHA on GhGitHubEvidenceProvider", async () => {
    const requestedEndpoints: string[] = [];
    const content = "export const alphaToken = 1;";
    const jsonFrame = (payload: unknown) =>
      Buffer.from(`HTTP/2 200\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(payload)}`);
    const runner: GhCommandRunner = {
      async run(args) {
        if (args[0] === "auth") return { exitCode: 0, stdout: Buffer.alloc(0), stderrDiagnostic: false };
        const endpoint = args[4]?.startsWith("/") ? args[4].slice(1) : (args[4] ?? "");
        requestedEndpoints.push(endpoint);
        if (endpoint.startsWith("search/code")) {
          return { exitCode: 0, stdout: jsonFrame({ total_count: 1, incomplete_results: false, items: [{ repository: { full_name: "acme/lib", private: false }, path: "src/alpha.ts" }] }), stderrDiagnostic: false };
        }
        if (endpoint.startsWith("search/repositories")) {
          return { exitCode: 0, stdout: jsonFrame({ items: [{ full_name: "acme/lib", html_url: "https://github.com/acme/lib", private: false }] }), stderrDiagnostic: false };
        }
        if (endpoint === "repos/acme/lib") {
          return { exitCode: 0, stdout: jsonFrame({ full_name: "acme/lib", owner: { login: "acme" }, name: "lib", default_branch: "main", html_url: "https://github.com/acme/lib", private: false }), stderrDiagnostic: false };
        }
        if (endpoint === "repos/acme/lib/commits/main") {
          return { exitCode: 0, stdout: Buffer.from(`HTTP/2 200\r\nContent-Type: text/plain\r\n\r\n${SHA}`), stderrDiagnostic: false };
        }
        if (endpoint === `repos/acme/lib/contents/src/alpha.ts?ref=${SHA}`) {
          const bytes = Buffer.from(content);
          const blobSha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
          return { exitCode: 0, stdout: jsonFrame({ type: "file", path: "src/alpha.ts", sha: blobSha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") }), stderrDiagnostic: false };
        }
        return { exitCode: 1, stdout: Buffer.from("HTTP/2 404\r\nContent-Type: application/json\r\n\r\n{}"), stderrDiagnostic: false };
      },
    };

    const provider = new GhGitHubEvidenceProvider({ runner });
    expect(provider.searchCapabilities().revisionPinning).toBe(true);

    const run = await executeBrief(brief, {
      provider,
      validateBrief: (item) => ({ brief: item, issues: [] }),
      compileProbes: ((_b: unknown, _c: unknown, ledger: never) => ({ probes: [probe], failures: [], ledger })) as never,
    });

    expect(requestedEndpoints.some((endpoint) => endpoint === `repos/acme/lib/contents/src/alpha.ts?ref=${SHA}`)).toBe(true);
    const files = run.observations.filter((item) => item.kind === "repository_file");
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((item) => item.revisionStatus === "immutable" && item.resolvedRevision === SHA)).toBe(true);
    expect(run.assessments[0]).toMatchObject({ status: "supported", subject: { repo: "acme/lib", revision: SHA } });
    expect(run.assessments[0]?.limitations.join(" ")).not.toContain("revision is unknown");
    expect(run.budgetLedger?.consumed.metadataCallBreakdown).toMatchObject({ revisionResolution: 1 });
    expect(run.observations.find((item) => item.anchor)?.anchor?.url).toContain(`/blob/${SHA}/`);
  });

  it("throws provider_not_configured from resolveRevision when no credentials exist and resolves defaultBranch when omitted", async () => {
    const unconfigured = new GitHubEvidenceProvider({ getGhToken: () => undefined });
    await expect(unconfigured.resolveRevision({ repo: "acme/lib", ref: "main" })).rejects.toMatchObject({
      code: "provider_not_configured",
    });

    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      urls.push(String(url));
      if (String(url).endsWith("/repos/acme/lib")) {
        return Response.json({ full_name: "acme/lib", owner: { login: "acme" }, name: "lib", default_branch: "trunk" });
      }
      return new Response(String(url).includes("/commits/trunk") ? SHA : "nope", {
        status: 200,
        headers: { "content-type": "application/vnd.github.sha" },
      });
    };
    const configured = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    expect(await configured.resolveRevision({ repo: "acme/lib" })).toEqual({ sha: SHA, ref: "trunk", source: "provider" });
    expect(urls.some((url) => url.endsWith("/repos/acme/lib"))).toBe(true);
  });
});
