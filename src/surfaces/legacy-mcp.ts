import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Schema } from "effect";
import { extractSchemaIssues, safeDecodeStrict, toStrictJsonSchema } from "../schemas/schemaHelpers.js";
import { redactLocalArtifactText } from "../core/redact.js";
import { capabilityFailure } from "../core/contracts/failure.js";
import type { LiveLayerOptions } from "./layers.js";
import {
  findImplementations,
  findImplementationsBaseInputSchema,
} from "../mcp/tools/findImplementations.js";
import { scoreRepos, scoreReposInputSchema } from "../mcp/tools/scoreRepos.js";
import {
  explainRepoPattern,
  explainRepoPatternInputSchema,
} from "../mcp/tools/explainRepoPattern.js";
import {
  writePlanArtifact,
  writePlanArtifactInputSchema,
} from "../mcp/tools/writePlanArtifact.js";
import {
  planResearch,
  planResearchAdvertisedInputSchema,
  planResearchBaseInputSchema,
} from "../mcp/tools/planResearch.js";


export function legacyTools(options: LiveLayerOptions = {}) {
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
    (input) => findImplementations(input, {}, options),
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
    (input) => writePlanArtifact(input, options.cacheDir),
  );

  return tools;
}

export function legacyInputError(tool: RegisteredTool, input: unknown): string | undefined {
  const validated = safeDecodeStrict(tool.inputSchema, input);
  if (validated._tag === "Success") return undefined;
  const details = extractSchemaIssues(validated.failure)
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "arguments"}: ${issue.message}`)
    .join("; ");
  return redactLocalArtifactText(`Input validation error: Invalid arguments for tool ${tool.definition.name}: ${details}`);
}

export async function callLegacyTool(tool: RegisteredTool, input: unknown) {
  try {
    const result = await tool.handler(input);
    return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
  } catch (error) {
    const payload = capabilityFailure(error);
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify({ error: payload }, null, 2) }],
    };
  }
}

export interface RegisteredTool {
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
