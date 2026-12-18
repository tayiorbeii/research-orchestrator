import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  DeepWikiMcpClient,
  DeepWikiOrientationExplainer,
  makeDeepWikiOrientationLayer,
  type DeepWikiTool,
} from "../src/adapters/deepwiki-mcp/index.js";
import { explainCapability } from "../src/core/contracts/evidence.js";
import type { ExplainInput } from "../src/core/ports/RepoExplainer.js";

interface Request {
  method: string | undefined;
  session: string | string[] | undefined;
  protocol: string | string[] | undefined;
  accept: string | undefined;
  contentType: string | undefined;
  body?: { id?: number; method: string; params?: { name: string; arguments: { repoName: string; question?: string } } };
}

const closeServers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closeServers.splice(0).map((close) => close()));
});

async function mcpServer(handler: (request: Request, response: ServerResponse) => void) {
  const requests: Request[] = [];
  const server = createServer(async (incoming, response) => {
    let body = "";
    for await (const chunk of incoming) body += chunk.toString();
    const request = {
      method: incoming.method,
      session: incoming.headers["mcp-session-id"],
      protocol: incoming.headers["mcp-protocol-version"],
      accept: incoming.headers.accept,
      contentType: incoming.headers["content-type"],
      body: body ? (JSON.parse(body) as Request["body"]) : undefined,
    };
    requests.push(request);
    handler(request, response);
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
  return { endpoint, requests };
}

const args = { repoName: "example/reader", visibility: "public" as const };
const wireArgs = { repoName: "example/reader" };
const payload = (text: string) => ({ content: [{ type: "text", text }] });

function json(response: ServerResponse, message: object): void {
  response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(message));
}

function initialize(request: Request, response: ServerResponse, session?: string): boolean {
  if (request.body?.method === "initialize") {
    if (session) response.setHeader("Mcp-Session-Id", session);
    json(response, { jsonrpc: "2.0", id: request.body.id, result: { protocolVersion: "2025-03-26" } });
    return true;
  }
  if (request.body?.method === "notifications/initialized") {
    response.writeHead(202).end();
    return true;
  }
  return false;
}

describe("DeepWikiMcpClient", () => {
  it.each([200, 405])("initializes once, echoes a session and tolerates DELETE %s", async (status) => {
    const { endpoint, requests } = await mcpServer((request, response) => {
      if (initialize(request, response, "session-one")) return;
      if (request.method === "DELETE") response.writeHead(status).end();
      else json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload(request.body!.params!.name) });
    });
    const client = new DeepWikiMcpClient({ endpoint });
    await expect(Promise.all([client.callTool("read_wiki_structure", args), client.callTool("read_wiki_contents", args)]))
      .resolves.toEqual([payload("read_wiki_structure"), payload("read_wiki_contents")]);
    await Promise.all([client.close(), client.close()]);
    expect(requests.map(({ method, body }) => body?.method ?? method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
      "tools/call",
      "DELETE",
    ]);
    expect(requests.map(({ body }) => body?.id)).toEqual([1, undefined, 2, 3, undefined]);
    expect(requests[0]?.session).toBeUndefined();
    expect(requests.slice(1).every(({ session }) => session === "session-one")).toBe(true);
    expect(
      requests.every(
        ({ protocol, accept, contentType }) =>
          protocol === "2025-03-26" && accept === "application/json, text/event-stream" && contentType === "application/json",
      ),
    ).toBe(true);
  });

  it("returns the matching SSE response while the stateless stream remains open", async () => {
    const { endpoint, requests } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      response.write(': keep-alive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\r\n\r\n');
      response.write('data: {"jsonrpc":"2.0","id":999,"result":{}}\n\n');
      response.write(`event: message\r\ndata: {"jsonrpc":"2.0","id":${request.body?.id},\r`);
      response.write(`\ndata: "result":${JSON.stringify(payload("wiki"))}}\r\n\r\n`);
    });
    const client = new DeepWikiMcpClient({ endpoint, timeoutMs: 2_000 });
    await expect(client.callTool("read_wiki_structure", args)).resolves.toEqual(payload("wiki"));
    await client.close();
    expect(requests.map(({ method }) => method)).toEqual(["POST", "POST", "POST"]);
    expect(requests.every(({ session }) => session === undefined)).toBe(true);
  });

  it("reinitializes an expired session before retrying the read", async () => {
    let sessions = 0;
    const { endpoint, requests } = await mcpServer((request, response) => {
      if (request.body?.method === "initialize") sessions++;
      if (initialize(request, response, `session-${sessions}`)) return;
      if (request.method === "DELETE") response.writeHead(200).end();
      else if (request.session === "session-1") response.writeHead(404).end();
      else json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("new session") });
    });
    const client = new DeepWikiMcpClient({ endpoint });
    await expect(client.callTool("read_wiki_structure", args)).resolves.toEqual(payload("new session"));
    await client.close();
    expect(requests.map(({ session }) => session)).toEqual([
      undefined,
      "session-1",
      "session-1",
      undefined,
      "session-2",
      "session-2",
      "session-2",
    ]);
  });

  it("distinguishes HTTP failures from JSON-RPC failures", async () => {
    const { endpoint } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      if (request.body?.params?.name === "read_wiki_structure") response.writeHead(429).end();
      else json(response, { jsonrpc: "2.0", id: request.body?.id, error: { code: -32603, message: "failed" } });
    });
    const client = new DeepWikiMcpClient({ endpoint });
    await expect(client.callTool("read_wiki_structure", args)).rejects.toThrow("HTTP 429");
    await expect(client.callTool("read_wiki_contents", args)).rejects.toThrow("JSON-RPC error -32603");
    await client.close();
  });

  it("times out when response bytes stop before a reply", async () => {
    const { endpoint } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      response.writeHead(200, { "Content-Type": "text/event-stream" }).write(": alive\n\n");
    });
    const client = new DeepWikiMcpClient({ endpoint, timeoutMs: 250 });
    await expect(client.callTool("read_wiki_contents", args)).rejects.toMatchObject({ code: "deepwiki_unavailable" });
    await client.close();
  });

  it("refuses unknown tools, invalid questions, and unconfirmed or private repos before network access", async () => {
    const { endpoint, requests } = await mcpServer(() => {});
    const client = new DeepWikiMcpClient({ endpoint });
    for (const tool of ["unknown", "write_wiki"]) {
      await expect(client.callTool(tool as DeepWikiTool, args)).rejects.toMatchObject({ code: "access_denied" });
    }
    for (const tool of ["ask_question", "ask_wiki_question"] as const) {
      await expect(client.callTool(tool, args)).rejects.toMatchObject({ code: "invalid_request" });
      await expect(client.callTool(tool, { ...args, question: "   " })).rejects.toMatchObject({ code: "invalid_request" });
    }
    await expect(client.askQuestion({ ...args, question: "" })).rejects.toMatchObject({ code: "invalid_request" });

    await expect(client.callTool("read_wiki_contents", { repoName: "example/reader" })).rejects.toMatchObject({ code: "access_denied" });
    await expect(client.callTool("read_wiki_contents", { repoName: "example/reader", visibility: "private" })).rejects.toMatchObject({
      code: "access_denied",
    });
    await expect(client.askQuestion({ repoName: "example/reader", question: "How?" })).rejects.toMatchObject({
      code: "access_denied",
    });
    await expect(
      client.askQuestion({ repoName: "example/reader", visibility: "private", question: "How?" }),
    ).rejects.toMatchObject({ code: "access_denied" });

    const unknownAuthority = new DeepWikiMcpClient({ endpoint, getVisibility: () => "unknown" });
    await expect(unknownAuthority.callTool("read_wiki_contents", args)).rejects.toMatchObject({ code: "access_denied" });
    await expect(unknownAuthority.askQuestion({ ...args, question: "How?" })).rejects.toMatchObject({ code: "access_denied" });
    expect(requests).toEqual([]);
  });

  it("calls ask_question with repoName and question on the wire without falling back on success", async () => {
    const { endpoint, requests } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      json(response, {
        jsonrpc: "2.0",
        id: request.body?.id,
        result: {
          content: [{ type: "text", text: "Analyzes text with registered recognizers." }],
          structuredContent: { result: "Analyzes text with registered recognizers." },
        },
      });
    });
    const client = new DeepWikiMcpClient({ endpoint });
    const res = await client.askQuestion({ ...args, question: "How does it work?" });
    await client.close();
    expect(res).toMatchObject({ structuredContent: { result: "Analyzes text with registered recognizers." } });
    expect(requests.filter(({ body }) => body?.method === "tools/call").map(({ body }) => body?.params)).toEqual([
      { name: "ask_question", arguments: { repoName: "example/reader", question: "How does it work?" } },
    ]);
  });

  it("falls back from ask_question to ask_wiki_question only on unsupported-tool errors", async () => {
    const { endpoint, requests } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      const tool = request.body?.params?.name;
      if (tool === "ask_question") {
        json(response, { jsonrpc: "2.0", id: request.body?.id, error: { code: -32601, message: "Tool ask_question not found" } });
      } else {
        json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("fallback answer") });
      }
    });
    const client = new DeepWikiMcpClient({ endpoint });
    await expect(client.askQuestion({ ...args, question: "Where?" })).resolves.toEqual(payload("fallback answer"));
    await client.close();
    expect(requests.filter(({ body }) => body?.method === "tools/call").map(({ body }) => body?.params?.name)).toEqual([
      "ask_question",
      "ask_wiki_question",
    ]);

    const bareMethodNotFoundServer = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      json(response, { jsonrpc: "2.0", id: request.body?.id, error: { code: -32601, message: "Method not found" } });
    });
    const bareClient = new DeepWikiMcpClient({ endpoint: bareMethodNotFoundServer.endpoint });
    await expect(bareClient.askQuestion({ ...args, question: "Where?" })).rejects.toMatchObject({
      code: "deepwiki_unavailable",
    });
    await bareClient.close();
    expect(bareMethodNotFoundServer.requests.filter(({ body }) => body?.method === "tools/call").map(({ body }) => body?.params?.name)).toEqual([
      "ask_question",
    ]);

    const unknownToolResultServer = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      if (request.body?.params?.name === "ask_question") {
        json(response, {
          jsonrpc: "2.0",
          id: request.body?.id,
          result: { isError: true, content: [{ type: "text", text: "Unknown tool: ask_question" }] },
        });
      } else {
        json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("fallback from isError") });
      }
    });
    const client2 = new DeepWikiMcpClient({ endpoint: unknownToolResultServer.endpoint });
    await expect(client2.askQuestion({ ...args, question: "Where?" })).resolves.toEqual(payload("fallback from isError"));
    await client2.close();
  });

  it("does not fall back from ask_question on HTTP 429, JSON-RPC -32603, or generic tool errors", async () => {
    const { endpoint, requests } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      if (request.body?.params?.arguments.question === "rate") response.writeHead(429).end();
      else if (request.body?.params?.arguments.question === "rpc") {
        json(response, { jsonrpc: "2.0", id: request.body?.id, error: { code: -32603, message: "internal failure" } });
      } else {
        json(response, {
          jsonrpc: "2.0",
          id: request.body?.id,
          result: { isError: true, content: [{ type: "text", text: "Repository not found" }] },
        });
      }
    });
    const client = new DeepWikiMcpClient({ endpoint });
    await expect(client.askQuestion({ ...args, question: "rate" })).rejects.toMatchObject({ code: "deepwiki_unavailable" });
    await expect(client.askQuestion({ ...args, question: "rpc" })).rejects.toMatchObject({ code: "deepwiki_unavailable" });
    await expect(client.askQuestion({ ...args, question: "repo" })).rejects.toMatchObject({ code: "deepwiki_unavailable" });
    await client.close();
    expect(requests.filter(({ body }) => body?.method === "tools/call").map(({ body }) => body?.params?.name)).toEqual([
      "ask_question",
      "ask_question",
      "ask_question",
    ]);
  });

  it("respects questionTimeoutMs defaulting to timeoutMs and overriding timeoutMs for ask_question", async () => {
    const { endpoint } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      setTimeout(() => {
        json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("slow answer") });
      }, 220);
    });

    const tightClient = new DeepWikiMcpClient({ endpoint, timeoutMs: 120 });
    await expect(tightClient.askQuestion({ ...args, question: "Slow?" })).rejects.toMatchObject({
      code: "deepwiki_unavailable",
    });
    await tightClient.close();

    const patientClient = new DeepWikiMcpClient({ endpoint, timeoutMs: 120, questionTimeoutMs: 2_000 });
    await expect(patientClient.askQuestion({ ...args, question: "Slow?" })).resolves.toEqual(payload("slow answer"));
    await patientClient.close();
  });

  it("matches replies in SSE batch arrays and clears rejected initialization promises", async () => {
    let attempts = 0;
    const { endpoint, requests } = await mcpServer((request, response) => {
      if (request.body?.method === "initialize") {
        attempts += 1;
        if (attempts === 1) {
          response.writeHead(503).end();
          return;
        }
      }
      if (initialize(request, response)) return;
      response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      response.write(
        `data: ${JSON.stringify([
          { jsonrpc: "2.0", id: 999, result: {} },
          { jsonrpc: "2.0", id: request.body?.id, result: payload("batched sse") },
        ])}\n\n`,
      );
    });
    const client = new DeepWikiMcpClient({ endpoint, timeoutMs: 2_000 });
    await expect(client.callTool("read_wiki_structure", args)).rejects.toMatchObject({ code: "deepwiki_unavailable" });
    await expect(client.callTool("read_wiki_structure", args)).resolves.toEqual(payload("batched sse"));
    await client.close();
    expect(requests.filter(({ body }) => body?.method === "tools/call")[0]?.body?.params).toEqual({
      name: "read_wiki_structure",
      arguments: wireArgs,
    });
  });
});

describe("DeepWikiOrientationExplainer", () => {
  it("answers via ask_question, includes wikiContext, omits confidence, and labels unverified guidance", async () => {
    const { endpoint, requests } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      const structure = "Overview\n========\n\n- Cache eviction\n- Deployment";
      const contents =
        "# Deployment\n\nProcesses run on a single host.\n\n## Cache eviction\n\nCache eviction removes expired entries.";
      const name = request.body?.params?.name;
      if (name === "read_wiki_structure") {
        json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload(structure) });
      } else if (name === "read_wiki_contents") {
        json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload(contents) });
      } else {
        const question = request.body?.params?.arguments.question;
        json(response, {
          jsonrpc: "2.0",
          id: request.body?.id,
          result: {
            content: [{ type: "text", text: `Live ask_question answer for: ${question}` }],
            structuredContent: { result: `Live ask_question answer for: ${question}` },
          },
        });
      }
    });
    const retrievedAt = "2026-01-01T00:00:00.000Z";
    const explainer = new DeepWikiOrientationExplainer({ endpoint, now: () => new Date(retrievedAt) });
    const result = await explainer.explain({
      repo: { repo: args.repoName, visibility: "public" },
      questions: ["How does cache eviction work?", "How is deployment wired?"],
      feature: {} as ExplainInput["feature"],
      freshnessPolicy: { requireCommitCheck: true },
    });

    expect(result).toMatchObject({
      provider: "deepwiki",
      source: "deepwiki",
      verified: false,
      evidenceStatus: "none",
      evidenceNote: "DeepWiki returned no structured source evidence for this answer.",
      wikiContext: {
        available: true,
        structureSummary: expect.stringContaining("Cache eviction"),
        excerpt: expect.stringContaining("removes expired entries"),
      },
      freshness: { retrievedAt, stale: true, indexedCommit: undefined, available: true, indexed: true },
    });
    expect(result.verificationGuidance).toContain("gh.searchCode");
    expect(result.verificationGuidance).toContain("gh.getFile");
    expect(result.verificationGuidance).toContain("40-character commit SHA");
    expect(result.warnings[0]).toContain("DeepWiki-sourced");
    expect(result.warnings[0]).toContain("unverified");
    expect(result.warnings[0]).toContain("orientation");
    expect(result.warnings[0]).toContain("no structured source evidence");

    expect(result.answers).toHaveLength(2);
    for (const answer of result.answers) {
      expect(answer).toMatchObject({
        source: "deepwiki",
        verified: false,
        retrievedAt,
        evidence: [],
        evidenceStatus: "none",
        evidenceNote: "DeepWiki returned no structured source evidence for this answer.",
      });
      expect(answer.answer).toContain("Live ask_question answer for:");
      expect("confidence" in answer).toBe(false);
    }

    expect(requests.filter(({ body }) => body?.method === "tools/call").map(({ body }) => body?.params)).toEqual([
      { name: "read_wiki_structure", arguments: wireArgs },
      { name: "read_wiki_contents", arguments: wireArgs },
      { name: "ask_question", arguments: { repoName: args.repoName, question: "How does cache eviction work?" } },
      { name: "ask_question", arguments: { repoName: args.repoName, question: "How is deployment wired?" } },
    ]);
  });

  it("attaches structured citations as unverified candidate anchors without trusting upstream proof flags", async () => {
    const { endpoint } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      const name = request.body?.params?.name;
      if (name === "read_wiki_structure" || name === "read_wiki_contents") {
        json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("Overview") });
        return;
      }
      json(response, {
        jsonrpc: "2.0",
        id: request.body?.id,
        result: {
          content: [{ type: "text", text: "Uses AnalyzerEngine.analyze()" }],
          structuredContent: {
            result: "Uses AnalyzerEngine.analyze()",
            citations: [
              {
                path: "src/analyzer.py",
                startLine: 10,
                endLine: 15,
                matchText: "def analyze(self):",
                proofLevel: "proved",
                verified: true,
              },
              { path: "../outside/secret.py" },
            ],
          },
        },
      });
    });

    const explainer = new DeepWikiOrientationExplainer({ endpoint });
    const result = await explainer.explain({
      repo: { repo: args.repoName, visibility: "public" },
      questions: ["How does analyze work?"],
      feature: {} as ExplainInput["feature"],
    });

    expect(result.evidenceStatus).toBe("attached");
    expect(result.answers[0]?.evidenceStatus).toBe("attached");
    expect(result.answers[0]?.evidence).toEqual([
      {
        id: "deepwiki_citation_q1_1",
        provider: "deepwiki",
        repo: args.repoName,
        path: "src/analyzer.py",
        startLine: 10,
        endLine: 15,
        matchText: "def analyze(self):",
        role: "deepwiki_citation",
        proofLevel: "candidate",
        verified: false,
      },
    ]);
    expect(result.anchors).toEqual(result.answers[0]?.evidence);
    expect("confidence" in result.answers[0]!).toBe(false);
  });

  it("treats wiki context reads as best-effort on deepwiki_unavailable while still answering questions", async () => {
    const { endpoint, requests } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      const name = request.body?.params?.name;
      if (name === "read_wiki_structure" || name === "read_wiki_contents") {
        response.writeHead(500).end();
        return;
      }
      json(response, {
        jsonrpc: "2.0",
        id: request.body?.id,
        result: { structuredContent: { result: "Direct answer without wiki context." } },
      });
    });

    const explainer = new DeepWikiOrientationExplainer({ endpoint });
    const result = await explainer.explain({
      repo: { repo: args.repoName, visibility: "public" },
      questions: ["How does it work?"],
      feature: {} as ExplainInput["feature"],
    });

    expect(result.wikiContext).toEqual({ available: false });
    expect(result.answers[0]?.answer).toBe("Direct answer without wiki context.");
    expect("confidence" in result.answers[0]!).toBe(false);
    expect(result.warnings.some((warning) => warning.includes("read_wiki_structure failed"))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes("read_wiki_contents failed"))).toBe(true);
    expect(requests.filter(({ body }) => body?.method === "tools/call").map(({ body }) => body?.params?.name)).toEqual([
      "read_wiki_structure",
      "read_wiki_contents",
      "ask_question",
    ]);
  });

  it("projects repo.explain capability output with DeepWiki source fields and omitted confidence", async () => {
    const { endpoint } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      const name = request.body?.params?.name;
      if (name === "read_wiki_structure") {
        json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("- Engine") });
      } else if (name === "read_wiki_contents") {
        json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("# Engine\n\nLoads recognizers.") });
      } else {
        json(response, {
          jsonrpc: "2.0",
          id: request.body?.id,
          result: payload("Engine selects matching recognizers."),
        });
      }
    });

    const layer = makeDeepWikiOrientationLayer({
      endpoint,
      getVisibility: () => "public",
    });
    const output = (await Effect.runPromise(
      explainCapability.handler({ repo: args.repoName, question: "How does Engine select recognizers?" }).pipe(
        Effect.provide(layer),
      ),
    )) as Record<string, unknown> & { answers: Array<Record<string, unknown>> };

    expect(output).toMatchObject({
      provider: "deepwiki",
      source: "deepwiki",
      verified: false,
      evidenceStatus: "none",
      evidenceNote: "DeepWiki returned no structured source evidence for this answer.",
      wikiContext: { available: true },
    });
    expect(output.verificationGuidance).toEqual(expect.stringContaining("gh.getFile"));
    expect(output.answers[0]?.answer).toBe("Engine selects matching recognizers.");
    expect("confidence" in output.answers[0]!).toBe(false);
  });

  it("skips private and unclassified repositories before network access, including authoritative unknown", async () => {
    const { endpoint, requests } = await mcpServer(() => {});
    const explainer = new DeepWikiOrientationExplainer({ endpoint, getVisibility: () => "private" });
    const repo = { repo: args.repoName, private: true };
    await expect(explainer.canExplain(repo)).resolves.toMatchObject({ available: false });
    await expect(explainer.canExplain({ repo: args.repoName, visibility: "public" })).resolves.toMatchObject({
      available: false,
    });
    await expect(
      explainer.explain({ repo, questions: [], feature: {} as ExplainInput["feature"] }),
    ).rejects.toMatchObject({ code: "access_denied" });
    const unknownAuthority = new DeepWikiOrientationExplainer({ endpoint, getVisibility: () => "unknown" });
    await expect(
      unknownAuthority.explain({
        repo: { repo: args.repoName, visibility: "public" },
        questions: [],
        feature: {} as ExplainInput["feature"],
      }),
    ).rejects.toMatchObject({ code: "access_denied" });
    await expect(new DeepWikiOrientationExplainer({ endpoint }).canExplain({ repo: args.repoName })).resolves.toMatchObject({
      available: false,
    });
    expect(requests).toEqual([]);
  });

  it("rejects allowPrivate on repo.explain contract schema and refuses private repos with zero requests", async () => {
    const { endpoint, requests } = await mcpServer(() => {});
    const { decodeToolInput } = await import("../src/capability/index.js");
    const { explainContract } = await import("../src/core/contracts/evidence.js");
    const decode = decodeToolInput(explainContract);
    const badExit = await Effect.runPromiseExit(
      decode({ repo: args.repoName, question: "How?", allowPrivate: true }),
    );
    expect(badExit._tag).toBe("Failure");

    const privateLayer = makeDeepWikiOrientationLayer({ endpoint, getVisibility: () => "private" });
    const exit = await Effect.runPromiseExit(
      explainCapability.handler({
        repo: args.repoName,
        question: "How?",
        allowPrivate: true,
      } as never).pipe(Effect.provide(privateLayer)),
    );
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("access_denied");
    expect(requests).toEqual([]);
  });

  it("maps HTTP 401/403 to access_denied and halts before later tool calls", async () => {
    const { endpoint, requests } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      if (request.body?.params?.name === "read_wiki_structure") {
        response.writeHead(403).end();
      } else {
        json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("should not run") });
      }
    });
    const explainer = new DeepWikiOrientationExplainer({ endpoint, getVisibility: () => "public" });
    await expect(
      explainer.explain({
        repo: { repo: args.repoName, visibility: "public" },
        questions: ["How?"],
        feature: {} as ExplainInput["feature"],
      }),
    ).rejects.toMatchObject({ code: "access_denied" });
    expect(requests.filter(({ body }) => body?.method === "tools/call").map(({ body }) => body?.params?.name)).toEqual([
      "read_wiki_structure",
    ]);

    const questionDenied = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      response.writeHead(401).end();
    });
    const client = new DeepWikiMcpClient({ endpoint: questionDenied.endpoint });
    await expect(client.askQuestion({ ...args, question: "How?" })).rejects.toMatchObject({ code: "access_denied" });
    await client.close();
  });

  it("never falls back on initialize -32601, wrong-tool errors, or tools/call method errors", async () => {
    const initUnsupported = await mcpServer((request, response) => {
      if (request.body?.method === "initialize") {
        json(response, { jsonrpc: "2.0", id: request.body.id, error: { code: -32601, message: "Method not found" } });
        return;
      }
      json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("unexpected") });
    });
    const initClient = new DeepWikiMcpClient({ endpoint: initUnsupported.endpoint });
    await expect(initClient.askQuestion({ ...args, question: "Where?" })).rejects.toMatchObject({
      code: "deepwiki_unavailable",
    });
    await initClient.close();
    expect(initUnsupported.requests.filter(({ body }) => body?.method === "tools/call")).toEqual([]);

    const otherToolServer = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      const q = request.body?.params?.arguments.question;
      if (q === "other-rpc") {
        json(response, {
          jsonrpc: "2.0",
          id: request.body?.id,
          error: { code: -32601, message: "Unknown tool: dep_helper" },
        });
      } else if (q === "tools-call-method") {
        json(response, {
          jsonrpc: "2.0",
          id: request.body?.id,
          error: { code: -32601, message: "Method not found: tools/call" },
        });
      } else {
        json(response, {
          jsonrpc: "2.0",
          id: request.body?.id,
          result: { isError: true, content: [{ type: "text", text: "Tool 'dep_helper' is not supported" }] },
        });
      }
    });
    const client = new DeepWikiMcpClient({ endpoint: otherToolServer.endpoint });
    await expect(client.askQuestion({ ...args, question: "other-rpc" })).rejects.toMatchObject({
      code: "deepwiki_unavailable",
    });
    await expect(client.askQuestion({ ...args, question: "tools-call-method" })).rejects.toMatchObject({
      code: "deepwiki_unavailable",
    });
    await expect(client.askQuestion({ ...args, question: "other-result" })).rejects.toMatchObject({
      code: "deepwiki_unavailable",
    });
    await client.close();
    expect(
      otherToolServer.requests.filter(({ body }) => body?.method === "tools/call").map(({ body }) => body?.params?.name),
    ).toEqual(["ask_question", "ask_question", "ask_question"]);
  });

  it("rejects malformed citation coordinates, fixes role, and validates citation URLs against source", async () => {
    const validSha = "a".repeat(40);
    const { endpoint } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      const name = request.body?.params?.name;
      if (name === "read_wiki_structure" || name === "read_wiki_contents") {
        json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("Overview") });
        return;
      }
      json(response, {
        jsonrpc: "2.0",
        id: request.body?.id,
        result: {
          structuredContent: {
            result: "Uses analyzer.",
            citations: [
              {
                repo: "bad repo",
                path: "src/analyzer.py",
                startLine: 1,
                endLine: 2,
                role: "behavior_proof",
                url: "https://github.com/example/reader/blob/main/src/analyzer.py",
              },
              {
                repo: "other/repo",
                path: "src/analyzer.py",
                startLine: 1,
              },
              {
                path: "src/analyzer.py",
                startLine: -1,
              },
              {
                path: "src/analyzer.py",
                startLine: 5,
                endLine: 3,
              },
              {
                path: "src/analyzer.py",
                endLine: 3,
              },
              {
                path: "src/analyzer.py",
                ref: "-bad-ref",
                startLine: 1,
              },
              {
                path: "src/analyzer.py",
                ref: validSha,
                startLine: 10,
                endLine: 12,
                matchText: "class Analyzer:",
                role: "behavior_proof",
                url: "https://github.com/evil/other/blob/main/src/analyzer.py#L10-L12",
              },
              {
                path: "src/good.py",
                ref: validSha,
                startLine: 4,
                endLine: 6,
                matchText: "return ok",
                role: "behavior_proof",
                url: `https://github.com/${args.repoName}/blob/${validSha}/src/good.py#L4-L6`,
              },
            ],
          },
        },
      });
    });

    const explainer = new DeepWikiOrientationExplainer({ endpoint, getVisibility: () => "public" });
    const result = await explainer.explain({
      repo: { repo: args.repoName, visibility: "public" },
      questions: ["How?"],
      feature: {} as ExplainInput["feature"],
    });
    expect(result.answers[0]?.evidence).toEqual([
      {
        id: "deepwiki_citation_q1_1",
        provider: "deepwiki",
        repo: args.repoName,
        ref: validSha,
        path: "src/analyzer.py",
        startLine: 10,
        endLine: 12,
        matchText: "class Analyzer:",
        role: "deepwiki_citation",
        proofLevel: "candidate",
        verified: false,
      },
      {
        id: "deepwiki_citation_q1_2",
        provider: "deepwiki",
        repo: args.repoName,
        ref: validSha,
        path: "src/good.py",
        startLine: 4,
        endLine: 6,
        matchText: "return ok",
        url: `https://github.com/${args.repoName}/blob/${validSha}/src/good.py#L4-L6`,
        role: "deepwiki_citation",
        proofLevel: "candidate",
        verified: false,
      },
    ]);
  });

  it("propagates Effect interruption and operation deadlines without blocking close", async () => {
    const { Duration, Fiber } = await import("effect");
    let questionAborted = false;
    const { endpoint } = await mcpServer((request, response) => {
      if (initialize(request, response, "sess-abort")) return;
      if (request.method === "DELETE") {
        // Deliberately hang DELETE to ensure close bounds cleanup <= timeoutMs.
        return;
      }
      if (request.body?.params?.name === "ask_question") {
        response.on("close", () => {
          if (!response.writableEnded) questionAborted = true;
        });
        return;
      }
      json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("ok") });
    });

    const layer = makeDeepWikiOrientationLayer({ endpoint, timeoutMs: 80, operationTimeoutMs: 5_000, getVisibility: () => "public" });
    const started = Date.now();
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkDetach(
          explainCapability.handler({ repo: args.repoName, question: "Slow question?" }).pipe(Effect.provide(layer)),
          { startImmediately: true },
        );
        return yield* Fiber.join(fiber).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(120),
            orElse: () => Fiber.interrupt(fiber).pipe(Effect.andThen(Effect.fail("timed_out" as const))),
          }),
        );
      }),
    );
    const elapsed = Date.now() - started;
    expect(exit._tag).toBe("Failure");
    expect(elapsed).toBeLessThan(2_000);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(questionAborted).toBe(true);
  });

  it("canExplain succeeds without calling read_wiki_structure", async () => {
    const { endpoint, requests } = await mcpServer(() => {});
    const explainer = new DeepWikiOrientationExplainer({ endpoint, getVisibility: () => "public" });
    await expect(explainer.canExplain({ repo: args.repoName })).resolves.toEqual({
      provider: "deepwiki",
      available: true,
    });
    expect(requests).toEqual([]);
  });

  it("aborts stalled visibility resolution and cleans up sessions on failed notifications/initialized", async () => {
    const { endpoint, requests } = await mcpServer((request, response) => {
      if (request.body?.method === "initialize") {
        response.setHeader("Mcp-Session-Id", "sess-init-fail");
        json(response, { jsonrpc: "2.0", id: request.body.id, result: { protocolVersion: "2025-03-26" } });
        return;
      }
      if (request.body?.method === "notifications/initialized") {
        response.writeHead(403).end();
        return;
      }
      if (request.method === "DELETE") {
        response.writeHead(200).end();
        return;
      }
    });

    const hangingVisibilityClient = new DeepWikiMcpClient({
      endpoint,
      timeoutMs: 15,
      getVisibility: () => new Promise(() => undefined),
    });
    const started = Date.now();
    await expect(hangingVisibilityClient.askQuestion({ repoName: args.repoName, question: "How?" })).rejects.toMatchObject({
      code: "deepwiki_unavailable",
    });
    expect(Date.now() - started).toBeLessThan(1_000);

    const extController = new AbortController();
    setTimeout(() => extController.abort(), 15);
    await expect(
      hangingVisibilityClient.checkPublicAccess({ repoName: args.repoName }, { signal: extController.signal, timeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: "deepwiki_unavailable" });
    await hangingVisibilityClient.close();

    const initFailClient = new DeepWikiMcpClient({ endpoint });
    await expect(initFailClient.askQuestion({ ...args, question: "How?" })).rejects.toMatchObject({
      code: "access_denied",
    });
    await initFailClient.close();
    expect(requests.map(({ method, body, session }) => ({ method: body?.method ?? method, session }))).toEqual([
      { method: "initialize", session: undefined },
      { method: "notifications/initialized", session: "sess-init-fail" },
      { method: "DELETE", session: "sess-init-fail" },
    ]);
  });

  it("rejects invalid git ref components and URL hash fragments mismatched against citation lines", async () => {
    const validSha = "a".repeat(40);
    const { endpoint } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      const name = request.body?.params?.name;
      if (name === "read_wiki_structure" || name === "read_wiki_contents") {
        json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("Overview") });
        return;
      }
      json(response, {
        jsonrpc: "2.0",
        id: request.body?.id,
        result: {
          structuredContent: {
            result: "Details.",
            citations: [
              { path: "src/a.py", ref: "foo/.hidden", startLine: 1 },
              { path: "src/a.py", ref: "foo/bar.lock", startLine: 1 },
              { path: "src/a.py", ref: "a//b", startLine: 1 },
              { path: "src/a.py", ref: "branch.", startLine: 1 },
              { path: "src/a.py", ref: "a@{0}", startLine: 1 },
              {
                path: "src/a.py",
                ref: validSha,
                startLine: 5,
                endLine: 6,
                url: `https://github.com/${args.repoName}/blob/${validSha}/src/a.py#L0-L2`,
              },
              {
                path: "src/b.py",
                ref: validSha,
                startLine: 5,
                endLine: 6,
                url: `https://github.com/${args.repoName}/blob/${validSha}/src/b.py#L5-L6`,
              },
            ],
          },
        },
      });
    });

    const explainer = new DeepWikiOrientationExplainer({ endpoint, getVisibility: () => "public" });
    const result = await explainer.explain({
      repo: { repo: args.repoName, visibility: "public" },
      questions: ["Details?"],
      feature: {} as ExplainInput["feature"],
    });
    expect(result.answers[0]?.evidence).toEqual([
      {
        id: "deepwiki_citation_q1_1",
        provider: "deepwiki",
        repo: args.repoName,
        ref: validSha,
        path: "src/a.py",
        startLine: 5,
        endLine: 6,
        role: "deepwiki_citation",
        proofLevel: "candidate",
        verified: false,
      },
      {
        id: "deepwiki_citation_q1_2",
        provider: "deepwiki",
        repo: args.repoName,
        ref: validSha,
        path: "src/b.py",
        startLine: 5,
        endLine: 6,
        url: `https://github.com/${args.repoName}/blob/${validSha}/src/b.py#L5-L6`,
        role: "deepwiki_citation",
        proofLevel: "candidate",
        verified: false,
      },
    ]);
  });

  it("does not fall back on -32602 repository errors, rejects URL-only hidden refs or unbacked fragments, and blocks post-close init", async () => {
    const repoErrorServer = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      json(response, { jsonrpc: "2.0", id: request.body?.id, error: { code: -32602, message: "ask_question: repository not found" } });
    });
    const repoErrorClient = new DeepWikiMcpClient({ endpoint: repoErrorServer.endpoint });
    await expect(repoErrorClient.askQuestion({ ...args, question: "Missing repo?" })).rejects.toMatchObject({
      code: "deepwiki_unavailable",
    });
    await repoErrorClient.close();
    expect(repoErrorServer.requests.filter(({ body }) => body?.method === "tools/call").map(({ body }) => body?.params?.name)).toEqual([
      "ask_question",
    ]);

    let resolveVis!: (value: "public") => void;
    const visPending = new Promise<"public">((resolve) => { resolveVis = resolve; });
    const raceServer = await mcpServer((request, response) => {
      if (initialize(request, response, "never-opened")) return;
      json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("unexpected") });
    });
    const raceClient = new DeepWikiMcpClient({
      endpoint: raceServer.endpoint,
      getVisibility: () => visPending,
    });
    const pendingCall = raceClient.callTool("read_wiki_structure", { repoName: args.repoName });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const closePromise = raceClient.close();
    resolveVis("public");
    await expect(pendingCall).rejects.toMatchObject({ code: "deepwiki_unavailable" });
    await closePromise;
    await raceClient.close();
    expect(raceServer.requests).toEqual([]);

    const urlFilterServer = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      const name = request.body?.params?.name;
      if (name === "read_wiki_structure" || name === "read_wiki_contents") {
        json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload("Overview") });
        return;
      }
      json(response, {
        jsonrpc: "2.0",
        id: request.body?.id,
        result: {
          structuredContent: {
            result: "URL-only test.",
            citations: [
              { path: "src/hidden.py", url: `https://github.com/${args.repoName}/blob/.hidden/src/hidden.py` },
              { path: "src/fragment.py", url: `https://github.com/${args.repoName}/blob/main/src/fragment.py#L50-L75` },
              { path: "src/ok.py", url: `https://github.com/${args.repoName}/blob/main/src/ok.py` },
            ],
          },
        },
      });
    });
    const urlExplainer = new DeepWikiOrientationExplainer({ endpoint: urlFilterServer.endpoint, getVisibility: () => "public" });
    const urlResult = await urlExplainer.explain({
      repo: { repo: args.repoName, visibility: "public" },
      questions: ["Details?"],
      feature: {} as ExplainInput["feature"],
    });
    expect(urlResult.answers[0]?.evidence).toEqual([
      {
        id: "deepwiki_citation_q1_1",
        provider: "deepwiki",
        repo: args.repoName,
        path: "src/hidden.py",
        role: "deepwiki_citation",
        proofLevel: "candidate",
        verified: false,
      },
      {
        id: "deepwiki_citation_q1_2",
        provider: "deepwiki",
        repo: args.repoName,
        path: "src/fragment.py",
        role: "deepwiki_citation",
        proofLevel: "candidate",
        verified: false,
      },
      {
        id: "deepwiki_citation_q1_3",
        provider: "deepwiki",
        repo: args.repoName,
        path: "src/ok.py",
        url: `https://github.com/${args.repoName}/blob/main/src/ok.py`,
        role: "deepwiki_citation",
        proofLevel: "candidate",
        verified: false,
      },
    ]);
  });
});
