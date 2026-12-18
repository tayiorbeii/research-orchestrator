import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Schema } from "effect";
import { extractSchemaIssues, safeDecodeStrict, toStrictJsonSchema } from "../schemas/schemaHelpers.js";
import { ResearchError } from "../core/errors.js";
import { ResearchCacheReadError } from "../cache/FileResearchCache.js";
import {
  findImplementations,
  findImplementationsBaseInputSchema,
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
import {
  planResearch,
  planResearchAdvertisedInputSchema,
  planResearchBaseInputSchema,
} from "./tools/planResearch.js";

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
    planResearchAdvertisedInputSchema,
    planResearchBaseInputSchema,
    planResearch,
  );

  register(
    tools,
    "research.findImplementations",
    "Find, score, and optionally prove repositories that implement a requested feature. Defaults to mock mode; pass mode:'octocode'|'github' when those providers are configured.",
    findImplementationsBaseInputSchema,
    findImplementationsBaseInputSchema,
    findImplementations,
  );
  register(
    tools,
    "research.scoreRepos",
    "Score existing candidate repositories against a feature spec, with optional exact evidence anchors.",
    scoreReposInputSchema,
    scoreReposInputSchema,
    scoreRepos,
  );
  register(
    tools,
    "research.explainRepoPattern",
    "Answer implementation questions for one or more selected repositories, with evidence anchors. DeepWiki enrichment is used only when configured and never as sole proof.",
    explainRepoPatternInputSchema,
    explainRepoPatternInputSchema,
    explainRepoPattern,
  );
  register(
    tools,
    "research.writePlanArtifact",
    "Write research.md, plan.md, evidence.json, and implementation-checklist.md from a research run (inline or cached runId). Inline observations and assessments are treated as external while receipts are derived; pass runId for engine-verified cached receipts. Artifacts are secret-redacted.",
    writePlanArtifactInputSchema,
    writePlanArtifactInputSchema,
    writePlanArtifact,
  );

  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Array.from(tools.values(), ({ definition }) => definition),
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const tool = tools.get(params.name);
    if (!tool) {
      throw new McpError(ErrorCode.InvalidParams, `Tool ${params.name} not found`);
    }

    const validated = safeDecodeStrict(tool.inputSchema, params.arguments);
    if (validated._tag === "Failure") {
      const details = extractSchemaIssues(validated.failure)
        .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "arguments"}: ${issue.message}`)
        .join("; ");
      throw new McpError(
        ErrorCode.InvalidParams,
        `Input validation error: Invalid arguments for tool ${params.name}: ${details}`,
      );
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
  inputSchema: Schema.ConstraintDecoder<unknown>;
  handler: (input: unknown) => Promise<unknown>;
}

function register(
  tools: Map<string, RegisteredTool>,
  name: string,
  description: string,
  advertisedSchema: Schema.Constraint,
  decodeSchema: Schema.ConstraintDecoder<unknown>,
  handler: RegisteredTool["handler"],
): void {
  const inputSchema = toStrictJsonSchema(advertisedSchema);
  if (inputSchema.type !== "object") throw new Error(`Input schema for ${name} must be an object`);
  tools.set(name, { definition: { name, description, inputSchema: { ...inputSchema, type: "object" } }, inputSchema: decodeSchema, handler });
}

export async function startServer(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // eslint-disable-next-line no-console
  console.error("research-orchestrator MCP server listening on stdio");
}
