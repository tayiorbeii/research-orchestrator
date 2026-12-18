import { NodeStdio } from "@effect/platform-node";
import { Cause, Context, Effect, Exit, Fiber, Layer, Logger } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { decodeToolInput, toToolkit } from "../capability/index.js";
import { researchCapabilities } from "../core/contracts/index.js";
import { redactLocalArtifactText } from "../core/redact.js";
import { callLegacyTool, legacyInputError, legacyTools, type RegisteredTool } from "./legacy-mcp.js";
import { makeLiveLayer, type LiveLayerOptions } from "./layers.js";

const owned = researchCapabilities.filter(({ contract }) =>
  contract.name !== "research.scoreRepos" && contract.name !== "research.writePlanArtifact",
);
const projection = toToolkit(owned);
const decoders = new Map(owned.map(({ contract }) => [contract.name as string, decodeToolInput(contract)]));

function timeoutFor(name: string) {
  switch (name) {
    case "research.find":
    case "research.findImplementations":
      return "31 minutes";
    case "repo.callGraph":
    case "research.explainRepoPattern":
      return "3 minutes";
    case "system.doctor":
    case "system.eval":
    case "repo.explain":
      return "90 seconds";
    default:
      return "60 seconds";
  }
}

function toolInputAndDeadline(legacy: ReadonlyMap<string, RegisteredTool>) {
  return McpServer.middleware()((run, { method, target, payload }) => {
    if (method !== "tools/call") return run;
    const decode = decoders.get(target);
    const args = typeof payload === "object" && payload !== null && "arguments" in payload ? payload.arguments : undefined;
    const legacyTool = legacy.get(target);
    const invalid = legacyTool && legacyInputError(legacyTool, args);
    if (invalid) return Effect.fail(new McpSchema.InvalidParams({ message: invalid }));
    const validate = decode
      ? Effect.asVoid(decode(args ?? {})).pipe(Effect.mapError((error) =>
        new McpSchema.InvalidParams({ message: redactLocalArtifactText(error.message) })))
      : Effect.void;
    return validate.pipe(Effect.andThen(Effect.gen(function* () {
      // The call can time out while an adapter operation still owns resources.
      // Its fiber keeps those resources open until that operation settles.
      const fiber = yield* Effect.forkDetach(run, { startImmediately: true });
      return yield* Fiber.join(fiber).pipe(Effect.timeoutOrElse({
        duration: timeoutFor(target),
        orElse: () => Effect.fail(new McpSchema.InternalError({ message: "Tool call timed out." })),
      }));
    })));
  });
}

function legacyToolLayer(legacy: ReadonlyMap<string, RegisteredTool>) {
  return Layer.effectDiscard(Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    for (const tool of legacy.values()) {
      yield* server.addTool({
        tool: new McpSchema.Tool(tool.definition),
        annotations: Context.empty(),
        handle: (input: unknown) => Effect.promise(() => callLegacyTool(tool, input)).pipe(
          Effect.map((result) => new McpSchema.CallToolResult(result)),
        ),
      });
    }
  }));
}

export function makeMcpStdioLayer(options: LiveLayerOptions = {}) {
  const legacy = legacyTools(options);
  const registrations = Layer.mergeAll(
    McpServer.toolkit(projection.toolkit).pipe(Layer.provide(projection.layer)),
    legacyToolLayer(legacy),
  ).pipe(Layer.provide(toolInputAndDeadline(legacy).layerGlobal), Layer.provide(makeLiveLayer(options)));
  return McpServer.layerStdio({
    name: "research-orchestrator",
    version: "0.1.0",
    protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26, McpProtocol.v2024_11_05],
    registrations,
  }).pipe(
    Layer.provide(NodeStdio.layer),
    Layer.provide(Logger.layer([Logger.consolePretty({ mode: "tty", colors: false })])),
    Layer.provide(Layer.succeed(Logger.LogToStderr, true)),
  );
}

export async function startServer(options: LiveLayerOptions = {}): Promise<void> {
  const result = await Effect.runPromiseExit(Effect.scoped(Effect.gen(function* () {
    yield* Layer.build(makeMcpStdioLayer(options));
    yield* Effect.sync(() => process.stderr.write("research-orchestrator MCP server listening on stdio\n"));
    return yield* Effect.never;
  })));
  // Effect interrupts the stdio owner after flushing responses on normal EOF.
  if (Exit.isFailure(result) && !Cause.hasInterruptsOnly(result.cause)) throw Cause.squash(result.cause);
}
