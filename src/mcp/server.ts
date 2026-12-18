import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { callLegacyTool, legacyInputError, legacyTools } from "../surfaces/legacy-mcp.js";

export { startServer } from "../surfaces/mcp.js";

/** Legacy SDK server for library callers supplying their own transport. */
export function createServer(): McpServer {
  const server = new McpServer(
    { name: "research-orchestrator", version: "0.1.0" },
    { capabilities: { tools: { listChanged: true } } },
  );
  const tools = legacyTools();

  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Array.from(tools.values(), ({ definition }) => definition),
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const tool = tools.get(params.name);
    if (!tool) throw new McpError(ErrorCode.InvalidParams, `Tool ${params.name} not found`);
    const invalid = legacyInputError(tool, params.arguments);
    if (invalid) throw new McpError(ErrorCode.InvalidParams, invalid);
    return callLegacyTool(tool, params.arguments);
  });

  return server;
}
