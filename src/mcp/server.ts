import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { LiveLayerOptions } from "../surfaces/layers.js";
import { callLegacyTool, legacyTools, timeoutMsFor, validateToolInput, type RegisteredTool } from "../surfaces/legacy-mcp.js";
import { ownedCapabilityTools } from "../surfaces/mcp.js";

export { startServer } from "../surfaces/mcp.js";

export interface CreateServerOptions extends LiveLayerOptions {
  timeoutMsFor?: (name: string) => number;
}

/** SDK server exposing all 22 owned and legacy research tools for custom transports. */
export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: "research-orchestrator", version: "0.1.0" },
    { capabilities: { tools: { listChanged: true } } },
  );
  const tools = new Map<string, RegisteredTool>([
    ...ownedCapabilityTools(options),
    ...legacyTools(options),
  ]);
  const getTimeoutMs = options.timeoutMsFor ?? timeoutMsFor;

  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Array.from(tools.values(), ({ definition }) => definition),
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const tool = tools.get(params.name);
    if (!tool) throw new McpError(ErrorCode.InvalidParams, `Tool ${params.name} not found`);
    const invalid = await validateToolInput(tool, params.arguments);
    if (invalid) throw new McpError(ErrorCode.InvalidParams, invalid);
    const deadlineMs = getTimeoutMs(params.name);
    const timeout = new AbortController();
    const signal = AbortSignal.any([extra.signal, timeout.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        callLegacyTool(tool, params.arguments, signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new McpError(ErrorCode.InternalError, "Tool call timed out."));
            timeout.abort();
          }, deadlineMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  });

  return server;
}
