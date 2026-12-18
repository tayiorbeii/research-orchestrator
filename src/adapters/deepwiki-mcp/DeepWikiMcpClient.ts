import { ResearchError } from "../../core/errors.js";

const PROTOCOL_VERSION = "2025-03-26";

export type DeepWikiReadTool = "read_wiki_structure" | "read_wiki_contents";
export type DeepWikiQuestionTool = "ask_question" | "ask_wiki_question";
export type DeepWikiTool = DeepWikiReadTool | DeepWikiQuestionTool;
export type DeepWikiRepoVisibility = "public" | "private" | "unknown";

export interface DeepWikiMcpClientOptions {
  endpoint?: string;
  timeoutMs?: number;
  questionTimeoutMs?: number;
  allowPrivate?: boolean;
  getVisibility?: (repoName: string) => DeepWikiRepoVisibility | Promise<DeepWikiRepoVisibility>;
}

export interface DeepWikiCallToolArgs {
  repoName: string;
  question?: string;
  visibility?: DeepWikiRepoVisibility;
  private?: boolean;
}

function unavailable(message: string): ResearchError {
  return new ResearchError("deepwiki_unavailable", message);
}

class DeepWikiHttpError extends ResearchError {
  constructor(readonly status: number, method: string) {
    super("deepwiki_unavailable", `DeepWiki MCP HTTP ${status} for ${method}.`);
  }
}

class DeepWikiUnsupportedToolError extends ResearchError {
  constructor(message: string) {
    super("deepwiki_unavailable", message);
  }
}

function isQuestionTool(name: string): name is DeepWikiQuestionTool {
  return name === "ask_question" || name === "ask_wiki_question";
}

function isAllowedTool(name: string): name is DeepWikiTool {
  return name === "read_wiki_structure" || name === "read_wiki_contents" || isQuestionTool(name);
}

function isUnknownToolMessage(text: string): boolean {
  return /\b(?:unknown tool|unsupported tool|no such tool|method not found|tool(?:\s+['"`]?[\w-]+['"`]?)?\s+(?:not found|is not supported|not supported|does not exist))\b/i.test(
    text,
  );
}

function errorTextFromToolResult(result: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (isRecord(item) && item.type === "text" && typeof item.text === "string" && item.text.trim()) {
        parts.push(item.text);
      }
    }
  }
  if (typeof result.message === "string" && result.message.trim()) parts.push(result.message);
  if (isRecord(result.structuredContent) && typeof result.structuredContent.error === "string" && result.structuredContent.error.trim()) {
    parts.push(result.structuredContent.error);
  }
  return parts.join(" ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function repliesTo(value: unknown, id: number): value is Record<string, unknown> {
  return isRecord(value) && value.jsonrpc === "2.0" && value.id === id &&
    (Object.hasOwn(value, "result") || Object.hasOwn(value, "error"));
}

function findReply(value: unknown, id: number): Record<string, unknown> | undefined {
  if (Array.isArray(value)) return value.find((entry: unknown) => repliesTo(entry, id));
  return repliesTo(value, id) ? value : undefined;
}

async function readSse(response: Response, id: number): Promise<Record<string, unknown> | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  const flushEvent = () => {
    if (data.length === 0) return undefined;
    const raw = data.join("\n");
    data = [];
    return findReply(JSON.parse(raw) as unknown, id);
  };
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        const trailing = (buffer + decoder.decode()).replace(/\r$/, "");
        if (trailing.startsWith("data:")) data.push(trailing.slice(5).replace(/^ /, ""));
        return flushEvent();
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        if (line !== "" || data.length === 0) continue;
        const matched = flushEvent();
        if (matched) return matched;
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export class DeepWikiMcpClient {
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly questionTimeoutMs: number;
  private readonly allowPrivate: boolean;
  private readonly getVisibility?: (repoName: string) => DeepWikiRepoVisibility | Promise<DeepWikiRepoVisibility>;
  private nextId = 0;
  private sessionId?: string;
  private initialization?: Promise<void>;
  private closing?: Promise<void>;

  constructor(options: DeepWikiMcpClientOptions = {}) {
    this.endpoint = options.endpoint ?? "https://mcp.deepwiki.com/mcp";
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.questionTimeoutMs = options.questionTimeoutMs ?? (options.timeoutMs !== undefined ? options.timeoutMs : 60_000);
    this.allowPrivate = options.allowPrivate ?? false;
    this.getVisibility = options.getVisibility;
  }

  private headers(): Record<string, string> {
    return {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
    };
  }

  private async checkRepoAccess(args: DeepWikiCallToolArgs): Promise<void> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(args.repoName) || args.repoName.split("/").some((part) => part === "." || part === "..")) {
      throw new ResearchError("access_denied", "DeepWiki requires a GitHub owner/name repository identifier.");
    }
    const reported: DeepWikiRepoVisibility = args.private === true
      ? "private"
      : args.visibility ?? (args.private === false ? "public" : "unknown");
    const visibility: DeepWikiRepoVisibility = reported === "private"
      ? "private"
      : this.getVisibility
        ? await this.getVisibility(args.repoName)
        : reported;
    if (visibility === "public" || (visibility === "private" && this.allowPrivate)) return;
    throw new ResearchError(
      "access_denied",
      visibility === "private"
        ? "DeepWiki access to private repositories requires explicit opt-in."
        : "DeepWiki requires a confirmed public repository.",
    );
  }

  private async post(method: string, params?: object, notification = false, timeoutMs = this.timeoutMs): Promise<unknown> {
    const id = notification ? undefined : ++this.nextId;
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        redirect: "error",
        headers: this.headers(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new DeepWikiHttpError(response.status, method);
      }
      if (method === "initialize") this.sessionId = response.headers.get("Mcp-Session-Id") ?? undefined;
      if (id === undefined) {
        void response.body?.cancel().catch(() => undefined);
        return;
      }

      const mediaType = response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
      let rawReply: unknown;
      if (mediaType === "text/event-stream") rawReply = await readSse(response, id);
      else if (mediaType === "application/json") rawReply = await response.json();
      else {
        void response.body?.cancel().catch(() => undefined);
        throw unavailable(`DeepWiki MCP returned an unsupported response type for ${method}.`);
      }
      const reply = findReply(rawReply, id);
      if (!reply) throw unavailable(`DeepWiki MCP returned no matching reply for ${method}.`);
      if (Object.hasOwn(reply, "error")) {
        const errCode = isRecord(reply.error) && typeof reply.error.code === "number" ? reply.error.code : undefined;
        const errMessage = isRecord(reply.error) && typeof reply.error.message === "string" ? reply.error.message : "";
        const codeSuffix = errCode !== undefined ? ` ${errCode}` : "";
        const message = `DeepWiki MCP JSON-RPC error${codeSuffix} for ${method}.`;
        if (errCode === -32601 || (errCode === -32602 && isUnknownToolMessage(errMessage))) {
          throw new DeepWikiUnsupportedToolError(message);
        }
        throw unavailable(message);
      }
      return reply.result;
    } catch (error) {
      if (error instanceof ResearchError) throw error;
      const reason = error instanceof Error ? error.name : "UnknownError";
      throw unavailable(`DeepWiki MCP transport failed for ${method} (${reason}).`);
    }
  }

  private async initialize(): Promise<void> {
    try {
      const result = await this.post("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "research-orchestrator", version: "0.1.0" },
      });
      if (!isRecord(result) || result.protocolVersion !== PROTOCOL_VERSION) {
        throw unavailable(`DeepWiki MCP did not negotiate protocol ${PROTOCOL_VERSION}.`);
      }
      await this.post("notifications/initialized", undefined, true);
    } catch (error) {
      this.sessionId = undefined;
      throw error;
    }
  }

  private ensureInitialized(force = false): Promise<void> {
    if (force || !this.initialization) {
      const pending = this.initialize().catch((error) => {
        if (this.initialization === pending) this.initialization = undefined;
        throw error;
      });
      this.initialization = pending;
    }
    return this.initialization;
  }

  async callTool(name: DeepWikiTool, args: DeepWikiCallToolArgs): Promise<unknown> {
    if (!isAllowedTool(name)) {
      throw new ResearchError("access_denied", "DeepWiki MCP permits only wiki reads and question tools.");
    }
    if (this.closing) throw unavailable("DeepWiki MCP client is closed.");
    await this.checkRepoAccess(args);
    const questionTool = isQuestionTool(name);
    if (questionTool && (typeof args.question !== "string" || args.question.trim().length === 0)) {
      throw new ResearchError("invalid_request", `DeepWiki MCP tool ${name} requires a non-empty question.`, { recoverable: false });
    }
    await this.ensureInitialized();
    const session = this.sessionId;
    const wireArgs = questionTool ? { repoName: args.repoName, question: args.question! } : { repoName: args.repoName };
    const params = { name, arguments: wireArgs };
    const callTimeoutMs = questionTool ? this.questionTimeoutMs : this.timeoutMs;
    let result: unknown;
    try {
      result = await this.post("tools/call", params, false, callTimeoutMs);
    } catch (error) {
      if (!session || this.closing || !(error instanceof DeepWikiHttpError) || error.status !== 404) throw error;
      if (this.sessionId === session) {
        this.sessionId = undefined;
        await this.ensureInitialized(true);
      } else {
        await this.ensureInitialized();
      }
      result = await this.post("tools/call", params, false, callTimeoutMs);
    }
    if (isRecord(result) && result.isError === true) {
      const message = `DeepWiki MCP tool ${name} reported an error.`;
      if (isUnknownToolMessage(errorTextFromToolResult(result))) {
        throw new DeepWikiUnsupportedToolError(message);
      }
      throw unavailable(message);
    }
    return result;
  }

  /**
   * Ask a repository question via DeepWiki MCP. Prefers `ask_question` and
   * falls back to `ask_wiki_question` only when the server reports that the
   * tool is unsupported or not found.
   */
  async askQuestion(args: DeepWikiCallToolArgs & { question: string }): Promise<unknown> {
    try {
      return await this.callTool("ask_question", args);
    } catch (error) {
      if (error instanceof DeepWikiUnsupportedToolError) {
        return await this.callTool("ask_wiki_question", args);
      }
      throw error;
    }
  }

  close(): Promise<void> {
    this.closing ??= this.endSession();
    return this.closing;
  }

  private async endSession(): Promise<void> {
    await this.initialization?.catch(() => undefined);
    if (!this.sessionId) return;
    try {
      const response = await fetch(this.endpoint, {
        method: "DELETE",
        redirect: "error",
        headers: this.headers(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      void response.body?.cancel().catch(() => undefined);
    } catch {
      // Session termination is best effort.
    } finally {
      this.sessionId = undefined;
    }
  }
}
