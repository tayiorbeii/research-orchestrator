import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  DeepWikiMcpClient,
  DeepWikiOrientationExplainer,
  type DeepWikiReadTool,
} from "../src/adapters/deepwiki-mcp/index.js";
import type { ExplainInput } from "../src/core/ports/RepoExplainer.js";

interface Request {
  method: string | undefined;
  session: string | string[] | undefined;
  protocol: string | string[] | undefined;
  accept: string | undefined;
  contentType: string | undefined;
  body?: { id?: number; method: string; params?: { name: string; arguments: { repoName: string } } };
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
      body: body ? JSON.parse(body) as Request["body"] : undefined,
    };
    requests.push(request);
    handler(request, response);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  closeServers.push(() => new Promise((done, reject) => {
    server.close((error) => error ? reject(error) : done());
    server.closeAllConnections();
  }));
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
      "initialize", "notifications/initialized", "tools/call", "tools/call", "DELETE",
    ]);
    expect(requests.map(({ body }) => body?.id)).toEqual([1, undefined, 2, 3, undefined]);
    expect(requests[0]?.session).toBeUndefined();
    expect(requests.slice(1).every(({ session }) => session === "session-one")).toBe(true);
    expect(requests.every(({ protocol, accept, contentType }) => protocol === "2025-03-26" &&
      accept === "application/json, text/event-stream" && contentType === "application/json")).toBe(true);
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
      undefined, "session-1", "session-1", undefined, "session-2", "session-2", "session-2",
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

  it.each(["ask_wiki_question", "unknown"])("refuses %s and unconfirmed or private repos before network access", async (name) => {
    const { endpoint, requests } = await mcpServer(() => {});
    const client = new DeepWikiMcpClient({ endpoint });
    await expect(client.callTool(name as DeepWikiReadTool, args)).rejects.toMatchObject({ code: "access_denied" });
    await expect(client.callTool("read_wiki_contents", { repoName: "example/reader" })).rejects.toMatchObject({ code: "access_denied" });
    await expect(client.callTool("read_wiki_contents", { repoName: "example/reader", visibility: "private" })).rejects.toMatchObject({ code: "access_denied" });
    const unknownAuthority = new DeepWikiMcpClient({ endpoint, getVisibility: () => "unknown" });
    await expect(unknownAuthority.callTool("read_wiki_contents", args)).rejects.toMatchObject({ code: "access_denied" });
    expect(requests).toEqual([]);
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
      response.write(`data: ${JSON.stringify([
        { jsonrpc: "2.0", id: 999, result: {} },
        { jsonrpc: "2.0", id: request.body?.id, result: payload("batched sse") },
      ])}\n\n`);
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
  it("selects lexical excerpts and records retrieval time without an indexed SHA", async () => {
    const { endpoint, requests } = await mcpServer((request, response) => {
      if (initialize(request, response)) return;
      const structure = "Overview\n========\n\n- Cache eviction\n- Deployment";
      const contents = "# Deployment\n\nProcesses run on a single host.\n\n## Cache eviction\n\nCache eviction removes expired entries.";
      json(response, { jsonrpc: "2.0", id: request.body?.id, result: payload(
        request.body?.params?.name === "read_wiki_structure" ? structure : contents,
      ) });
    });
    const retrievedAt = "2026-01-01T00:00:00.000Z";
    const explainer = new DeepWikiOrientationExplainer({ endpoint, now: () => new Date(retrievedAt) });
    const result = await explainer.explain({
      repo: { repo: args.repoName, visibility: "public" },
      questions: ["How does cache eviction work?", "Who inspects the aqueduct?"],
      feature: {} as ExplainInput["feature"],
      freshnessPolicy: { requireCommitCheck: true },
    });
    expect(result).toMatchObject({ provider: "deepwiki", freshness: { retrievedAt, stale: true, indexedCommit: undefined } });
    expect(result.warnings.join(" ")).toContain("orientation");
    expect(result.answers[0]).toMatchObject({ verified: false, retrievedAt, answer: expect.stringContaining("removes expired entries") });
    expect(result.answers[1]?.confidence).toBe(0);
    expect(result.answers.every(({ verified, confidence }) => !verified && confidence <= 0.5)).toBe(true);
    expect(requests.filter(({ body }) => body?.method === "tools/call").map(({ body }) => body?.params)).toEqual([
      { name: "read_wiki_structure", arguments: wireArgs }, { name: "read_wiki_contents", arguments: wireArgs },
    ]);
  });

  it("skips private and unclassified repositories before network access, including authoritative unknown", async () => {
    const { endpoint, requests } = await mcpServer(() => {});
    const explainer = new DeepWikiOrientationExplainer({ endpoint, getVisibility: () => "private" });
    const repo = { repo: args.repoName, private: true };
    await expect(explainer.canExplain(repo)).resolves.toMatchObject({ available: false });
    await expect(explainer.canExplain({ repo: args.repoName, visibility: "public" }))
      .resolves.toMatchObject({ available: false });
    await expect(explainer.explain({ repo, questions: [], feature: {} as ExplainInput["feature"] }))
      .rejects.toMatchObject({ code: "access_denied" });
    const unknownAuthority = new DeepWikiOrientationExplainer({ endpoint, getVisibility: () => "unknown" });
    await expect(unknownAuthority.explain({
      repo: { repo: args.repoName, visibility: "public" },
      questions: [],
      feature: {} as ExplainInput["feature"],
    })).rejects.toMatchObject({ code: "access_denied" });
    await expect(new DeepWikiOrientationExplainer({ endpoint }).canExplain({ repo: args.repoName }))
      .resolves.toMatchObject({ available: false });
    expect(requests).toEqual([]);
  });
});
