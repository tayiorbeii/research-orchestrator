import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Schema } from "effect";
import { toStrictJsonSchema } from "../schemas/schemaHelpers.js";
import { ResearchError } from "../core/errors.js";
import { ResearchCacheReadError } from "../cache/FileResearchCache.js";
import {
  findImplementations,
  findImplementationsInputSchema,
} from "./tools/findImplementations.js";
import { scoreRepos, scoreReposInputSchema } from "./tools/scoreRepos.js";
import {
  explainRepoPattern,
  explainRepoPatternInputSchema,
} from "./tools/explainRepoPattern.js";
import {
  writePlanArtifact,
  writePlanArtifactInputSchema,
} from "./tools/writePlanArtifact.js";
import { planResearch, planResearchInputSchema } from "./tools/planResearch.js";

/**
 * MCP server exposing the research.* tools (docs/08_mcp_tool_spec.md).
 * Tools call the same core services as the CLI, support mock mode, and
 * return structured errors instead of throwing opaque failures. Large
 * artifacts are written to files, never dumped into responses.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    { name: "research-orchestrator", version: "0.1.0" },
    { capabilities: { tools: { listChanged: true } } },
  );
  const tools = new Map<string, RegisteredTool>();

  register(
    tools,
    "research.planResearch",
    "Draft or revise a structured research brief with host lookup submissions and return readiness or question-scoped vocabulary needs. Planning does not perform provider research.",
    planResearchInputSchema,
    planResearch,
  );

  register(
    tools,
    "research.findImplementations",
    "Find, score, and optionally prove repositories that implement a requested feature. Defaults to mock mode; pass mode:'octocode'|'github' when those providers are configured.",
    findImplementationsInputSchema,
    findImplementations,
  );
  register(
    tools,
    "research.scoreRepos",
    "Score existing candidate repositories against a feature spec, with optional exact evidence anchors.",
    scoreReposInputSchema,
    scoreRepos,
  );
  register(
    tools,
    "research.explainRepoPattern",
    "Answer implementation questions for one or more selected repositories, with evidence anchors. DeepWiki enrichment is used only when configured and never as sole proof.",
    explainRepoPatternInputSchema,
    explainRepoPattern,
  );
  register(
    tools,
    "research.writePlanArtifact",
    "Write research.md, plan.md, evidence.json, and implementation-checklist.md from a research run (inline or cached runId). Inline observations and assessments are treated as external while receipts are derived; pass runId for engine-verified cached receipts. Artifacts are secret-redacted.",
    writePlanArtifactInputSchema,
    writePlanArtifact,
  );

  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Array.from(tools.values(), ({ definition }) => definition),
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const tool = tools.get(params.name);
    if (!tool) {
      return { isError: true, content: [{ type: "text", text: `Tool ${params.name} not found` }] };
    }

    try {
      const result = await tool.handler(params.arguments);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      const payload =
        error instanceof ResearchError
          ? error.toJSON()
          : error instanceof ResearchCacheReadError
            ? { code: error.code, message: error.message, recoverable: error.code !== "unknown_schema_version" }
            : {
                code: "incomplete_results",
                message: error instanceof Error ? error.message : String(error),
                recoverable: false,
              };
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: payload }, null, 2) }],
      };
    }
  });

  return server;
}

interface RegisteredTool {
  definition: Tool;
  handler: (input: unknown) => Promise<unknown>;
}

function register(
  tools: Map<string, RegisteredTool>,
  name: string,
  description: string,
  schema: Schema.Constraint,
  handler: RegisteredTool["handler"],
): void {
  const inputSchema = toStrictJsonSchema(schema);
  if (inputSchema.type !== "object") throw new Error(`Input schema for ${name} must be an object`);
  tools.set(name, { definition: { name, description, inputSchema: { ...inputSchema, type: "object" } }, handler });
}

export async function startServer(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // eslint-disable-next-line no-console
  console.error("research-orchestrator MCP server listening on stdio");
}
