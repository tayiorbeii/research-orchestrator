import { ResearchError } from "../../core/errors.js";

const PROTOCOL_VERSION = "2025-03-26";
const MAX_CLOSE_TIMEOUT_MS = 2_000;

export type DeepWikiReadTool = "read_wiki_structure" | "read_wiki_contents";
export type DeepWikiQuestionTool = "ask_question" | "ask_wiki_question";
export type DeepWikiTool = DeepWikiReadTool | DeepWikiQuestionTool;
export type DeepWikiRepoVisibility = "public" | "private" | "unknown";

export interface DeepWikiMcpClientOptions {
  endpoint?: string;
  timeoutMs?: number;
  questionTimeoutMs?: number;
  getVisibility?: (repoName: string) => DeepWikiRepoVisibility | Promise<DeepWikiRepoVisibility>;
}

export interface DeepWikiCallToolArgs {
  repoName: string;
  question?: string;
  visibility?: DeepWikiRepoVisibility;
  private?: boolean;
}

export interface DeepWikiCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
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

function namedOtherTool(text: string, expectedTool: string): boolean {
  const expectedLower = expectedTool.toLowerCase();
  const patterns = [
    /\b(?:unknown|unsupported|missing)\s+(?:tool|method)(?:\s*[:=]\s*|\s+)['"`]?([\w./-]+)['"`]?/gi,
    /\bno\s+such\s+(?:tool|method)(?:\s*[:=]\s*|\s+)['"`]?([\w./-]+)['"`]?/gi,
    /\b(?:tool|method)\s+['"`]?([\w./-]+)['"`]?\s+(?:is\s+)?(?:not found|not supported|unsupported|does not exist|unknown)/gi,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const named = match[1]?.toLowerCase();
      if (named && named !== expectedLower) return true;
    }
  }
  return false;
}

function isUnsupportedToolMessage(text: string, toolName: string): boolean {
  if (/\btools\/call\b/i.test(text) || namedOtherTool(text, toolName)) return false;
  const escaped = toolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const target = `['"\`]?${escaped}['"\`]?(?![\\w.-])`;
  const preBound = "(?<![\\w.-])";
  const statusVerb = "(?:is\\s+)?(?:not\\s+found|not\\s+supported|unsupported|unknown|does\\s+not\\s+exist)";
  const patterns = [
    new RegExp(`(?:unknown|unsupported|missing|unrecognized|invalid)\\s+(?:tool|method)(?:\\s*[:=]\\s*|\\s+)${target}`, "i"),
    new RegExp(`no\\s+such\\s+(?:tool|method)(?:\\s*[:=]\\s*|\\s+)${target}`, "i"),
    new RegExp(`(?:tool|method)\\s+not\\s+found(?:\\s*[:=]\\s*|\\s+)${target}`, "i"),
    new RegExp(`(?:tool|method)\\s+${target}\\s+${statusVerb}`, "i"),
    new RegExp(`${preBound}${target}\\s+(?:${statusVerb}|is\\s+not\\s+a\\s+(?:known|valid|supported)\\s+(?:tool|method))`, "i"),
    new RegExp(`${preBound}${target}\\s*[:=-]\\s*(?:(?:unknown|unsupported|missing|no\\s+such)\\s+(?:tool|method)|(?:tool|method)\\s+${statusVerb})`, "i"),
  ];
  return patterns.some((pattern) => pattern.test(text));
}

async function awaitAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw unavailable("DeepWiki MCP request aborted or timed out.");
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(unavailable("DeepWiki MCP request aborted or timed out."));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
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

function combineSignals(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const stepSignal = AbortSignal.timeout(Math.max(1, timeoutMs));
  return externalSignal ? AbortSignal.any([externalSignal, stepSignal]) : stepSignal;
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
  private readonly getVisibility?: (repoName: string) => DeepWikiRepoVisibility | Promise<DeepWikiRepoVisibility>;
  private readonly closeController = new AbortController();
  private nextId = 0;
  private sessionId?: string;
  private initialization?: Promise<void>;
  private closing?: Promise<void>;

  constructor(options: DeepWikiMcpClientOptions = {}) {
    this.endpoint = options.endpoint ?? "https://mcp.deepwiki.com/mcp";
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.questionTimeoutMs = options.questionTimeoutMs ?? (options.timeoutMs !== undefined ? options.timeoutMs : 60_000);
    this.getVisibility = options.getVisibility;
  }

  private headers(sessionId = this.sessionId): Record<string, string> {
    return {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    };
  }

  private isClosed(): boolean {
    return Boolean(this.closing) || this.closeController.signal.aborted;
  }

  private async deleteSession(sessionId: string, timeoutMs = Math.min(this.timeoutMs, MAX_CLOSE_TIMEOUT_MS)): Promise<void> {
    try {
      const response = await fetch(this.endpoint, {
        method: "DELETE",
        redirect: "error",
        headers: this.headers(sessionId),
        signal: AbortSignal.timeout(timeoutMs),
      });
      void response.body?.cancel().catch(() => undefined);
    } catch {
      // Session termination is best effort.
    }
  }

  async checkPublicAccess(
    args: DeepWikiCallToolArgs,
    options: DeepWikiCallOptions = {},
  ): Promise<{ allowed: true } | { allowed: false; reason: string }> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(args.repoName) || args.repoName.split("/").some((part) => part === "." || part === "..")) {
      return { allowed: false, reason: "DeepWiki requires a GitHub owner/name repository identifier." };
    }
    const reported: DeepWikiRepoVisibility = args.private === true
      ? "private"
      : args.visibility ?? (args.private === false ? "public" : "unknown");
    let visibility: DeepWikiRepoVisibility = reported;
    if (reported !== "private" && this.getVisibility) {
      const visSignal = combineSignals(options.timeoutMs ?? this.timeoutMs, options.signal);
      try {
        visibility = await awaitAbortable(Promise.resolve(this.getVisibility(args.repoName)), visSignal);
      } catch (error) {
        if (visSignal.aborted) {
          throw error instanceof ResearchError ? error : unavailable("DeepWiki MCP visibility check aborted or timed out.");
        }
        visibility = "unknown";
      }
    }
    if (visibility === "public") return { allowed: true };
    return {
      allowed: false,
      reason: visibility === "private"
        ? "DeepWiki refuses private repositories; only confirmed public repositories are permitted."
        : "DeepWiki requires a confirmed public repository.",
    };
  }

  private async assertPublicAccess(args: DeepWikiCallToolArgs, options: DeepWikiCallOptions = {}): Promise<void> {
    const access = await this.checkPublicAccess(args, options);
    if (!access.allowed) {
      throw new ResearchError("access_denied", access.reason, { recoverable: false });
    }
  }

  private async post(
    method: string,
    params?: object,
    notification = false,
    timeoutMs = this.timeoutMs,
    signal?: AbortSignal,
    calledTool?: DeepWikiTool,
  ): Promise<unknown> {
    if (this.isClosed()) {
      throw unavailable("DeepWiki MCP client is closed.");
    }
    if (signal?.aborted) {
      throw unavailable(`DeepWiki MCP request aborted before ${method}.`);
    }
    const id = notification ? undefined : ++this.nextId;
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        redirect: "error",
        headers: this.headers(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: combineSignals(timeoutMs, signal),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 401 || response.status === 403) {
          throw new ResearchError("access_denied", `DeepWiki MCP denied access (HTTP ${response.status}) for ${method}.`, {
            recoverable: false,
          });
        }
        throw new DeepWikiHttpError(response.status, method);
      }
      if (method === "initialize") {
        const newSessionId = response.headers.get("Mcp-Session-Id") ?? undefined;
        if (this.isClosed()) {
          void response.body?.cancel().catch(() => undefined);
          if (newSessionId) await this.deleteSession(newSessionId);
          throw unavailable("DeepWiki MCP client is closed.");
        }
        this.sessionId = newSessionId;
      }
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
        if (
          method === "tools/call" &&
          calledTool &&
          (errCode === -32601 || errCode === -32602) &&
          isUnsupportedToolMessage(errMessage, calledTool)
        ) {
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

  private async initialize(signal?: AbortSignal, timeoutMs = this.timeoutMs): Promise<void> {
    const stepTimeout = Math.min(this.timeoutMs, timeoutMs);
    const result = await this.post(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "research-orchestrator", version: "0.1.0" },
      },
      false,
      stepTimeout,
      signal,
    );
    if (!isRecord(result) || result.protocolVersion !== PROTOCOL_VERSION) {
      throw unavailable(`DeepWiki MCP did not negotiate protocol ${PROTOCOL_VERSION}.`);
    }
    await this.post("notifications/initialized", undefined, true, stepTimeout, signal);
  }

  private ensureInitialized(force = false, signal?: AbortSignal, timeoutMs = this.timeoutMs): Promise<void> {
    if (this.isClosed()) {
      return Promise.reject(unavailable("DeepWiki MCP client is closed."));
    }
    if (force || !this.initialization) {
      const pending = this.initialize(signal, timeoutMs).catch((error) => {
        if (this.initialization === pending) this.initialization = undefined;
        throw error;
      });
      this.initialization = pending;
    }
    return this.initialization;
  }

  async callTool(name: DeepWikiTool, args: DeepWikiCallToolArgs, options: DeepWikiCallOptions = {}): Promise<unknown> {
    if (!isAllowedTool(name)) {
      throw new ResearchError("access_denied", "DeepWiki MCP permits only wiki reads and question tools.");
    }
    if (this.isClosed()) throw unavailable("DeepWiki MCP client is closed.");
    if (options.signal?.aborted) throw unavailable(`DeepWiki MCP request aborted before ${name}.`);
    const effectiveSignal = options.signal
      ? AbortSignal.any([this.closeController.signal, options.signal])
      : this.closeController.signal;
    const questionTool = isQuestionTool(name);
    const callTimeoutMs = options.timeoutMs ?? (questionTool ? this.questionTimeoutMs : this.timeoutMs);
    await this.assertPublicAccess(args, { signal: effectiveSignal, timeoutMs: callTimeoutMs });
    if (this.isClosed()) throw unavailable("DeepWiki MCP client is closed.");
    if (questionTool && (typeof args.question !== "string" || args.question.trim().length === 0)) {
      throw new ResearchError("invalid_request", `DeepWiki MCP tool ${name} requires a non-empty question.`, { recoverable: false });
    }
    await this.ensureInitialized(false, effectiveSignal, callTimeoutMs);
    if (this.isClosed()) throw unavailable("DeepWiki MCP client is closed.");
    const session = this.sessionId;
    const wireArgs = questionTool ? { repoName: args.repoName, question: args.question! } : { repoName: args.repoName };
    const params = { name, arguments: wireArgs };
    let result: unknown;
    try {
      result = await this.post("tools/call", params, false, callTimeoutMs, effectiveSignal, name);
    } catch (error) {
      if (
        effectiveSignal.aborted ||
        !session ||
        this.isClosed() ||
        !(error instanceof DeepWikiHttpError) ||
        error.status !== 404
      ) {
        throw error;
      }
      if (this.sessionId === session) {
        this.sessionId = undefined;
        await this.ensureInitialized(true, effectiveSignal, callTimeoutMs);
      } else {
        await this.ensureInitialized(false, effectiveSignal, callTimeoutMs);
      }
      if (this.isClosed()) throw unavailable("DeepWiki MCP client is closed.");
      result = await this.post("tools/call", params, false, callTimeoutMs, effectiveSignal, name);
    }
    if (isRecord(result) && result.isError === true) {
      const message = `DeepWiki MCP tool ${name} reported an error.`;
      if (isUnsupportedToolMessage(errorTextFromToolResult(result), name)) {
        throw new DeepWikiUnsupportedToolError(message);
      }
      throw unavailable(message);
    }
    return result;
  }

  /**
   * Ask a repository question via DeepWiki MCP. Prefers `ask_question` and
   * falls back to `ask_wiki_question` only when `tools/call` reports that
   * `ask_question` is unsupported or not found.
   */
  async askQuestion(
    args: DeepWikiCallToolArgs & { question: string },
    options: DeepWikiCallOptions = {},
  ): Promise<unknown> {
    try {
      return await this.callTool("ask_question", args, options);
    } catch (error) {
      if (!this.isClosed() && !options.signal?.aborted && error instanceof DeepWikiUnsupportedToolError) {
        return await this.callTool("ask_wiki_question", args, options);
      }
      throw error;
    }
  }

  close(): Promise<void> {
    this.closeController.abort();
    this.closing ??= this.endSession();
    return this.closing;
  }

  private async endSession(): Promise<void> {
    const closeTimeoutMs = Math.min(this.timeoutMs, MAX_CLOSE_TIMEOUT_MS);
    await Promise.race([
      this.initialization?.catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, closeTimeoutMs)),
    ]);
    const sessionId = this.sessionId;
    if (!sessionId) return;
    this.sessionId = undefined;
    await this.deleteSession(sessionId, closeTimeoutMs);
  }
}
