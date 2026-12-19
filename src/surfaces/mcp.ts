import { NodeStdio } from "@effect/platform-node";
import { Cause, Context, Duration, Effect, Exit, Fiber, Layer, Logger, Schema } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { resolveCacheDir } from "../cache/cacheDir.js";
import { CurrentSurface, decodeToolInput, inputJsonSchemaOf, toToolkit } from "../capability/index.js";
import { capabilityFailure, capabilityFailureSchema, sanitizeFailure } from "../core/contracts/failure.js";
import { researchCapabilities } from "../core/contracts/index.js";
import { redactLocalArtifactText } from "../core/redact.js";
import { callLegacyTool, legacyInputError, legacyTools, timeoutMsFor, type RegisteredTool } from "./legacy-mcp.js";
import { makeLiveLayer, type LiveLayerOptions } from "./layers.js";

const owned = researchCapabilities.filter(({ contract }) =>
  contract.name !== "research.scoreRepos" && contract.name !== "research.writePlanArtifact",
);
const projection = toToolkit(owned);
const decoders = new Map(owned.map(({ contract }) => [contract.name as string, decodeToolInput(contract)]));
const decodeFailure = Schema.decodeUnknownOption(capabilityFailureSchema);

export function ownedCapabilityTools(options: LiveLayerOptions = {}): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const layer = makeLiveLayer(options);
  for (const capability of owned) {
    const { contract } = capability;
    const decode = decoders.get(contract.name)!;
    const inputSchema = inputJsonSchemaOf(contract.input, contract.strictInput) as unknown as Tool["inputSchema"];
    if (inputSchema.type !== "object") throw new Error(`Input schema for ${contract.name} must be an object`);
    const handler: (decoded: never) => Effect.Effect<unknown, unknown, Layer.Success<typeof layer>> = capability.handler;
    tools.set(contract.name, {
      definition: {
        name: contract.name,
        description: contract.description,
        inputSchema: { ...inputSchema, type: "object" },
      },
      validate: async (input) => {
        const exit = await Effect.runPromiseExit(decode(input ?? {}));
        if (Exit.isSuccess(exit)) return undefined;
        const squashed = Cause.squash(exit.cause);
        const message = squashed instanceof Error ? squashed.message : String(squashed);
        return redactLocalArtifactText(`Input validation error: Invalid arguments for tool ${contract.name}: ${message}`);
      },
      call: async (input, signal) => {
        const exit = await Effect.runPromiseExit(
          Effect.scoped(
            decode(input ?? {}).pipe(
              Effect.flatMap((decoded) => handler(decoded as never)),
              Effect.provideService(CurrentSurface, "mcp"),
              Effect.provide(layer),
            ),
          ),
          { signal },
        );
        if (Exit.isSuccess(exit)) {
          return { content: [{ type: "text" as const, text: JSON.stringify(exit.value, null, 2) }] };
        }
        const squashed = Cause.squash(exit.cause);
        const parsedFailure = decodeFailure(squashed);
        const payload = parsedFailure._tag === "Some" ? sanitizeFailure(parsedFailure.value) : capabilityFailure(squashed);
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify({ error: payload }, null, 2) }] };
      },
    });
  }
  return tools;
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
      return yield* Fiber.join(fiber).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMsFor(target)),
          orElse: () => Effect.forkDetach(Fiber.interrupt(fiber)).pipe(
            Effect.andThen(Effect.fail(new McpSchema.InternalError({ message: "Tool call timed out." }))),
          ),
        }),
        Effect.onInterrupt(() => Effect.forkDetach(Fiber.interrupt(fiber))),
      );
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
        handle: (input: unknown) => Effect.promise((signal) => callLegacyTool(tool, input, signal)).pipe(
          Effect.map((result) => new McpSchema.CallToolResult(result)),
        ),
      });
    }
  }));
}

export function makeMcpStdioLayer(options: LiveLayerOptions = {}) {
  const resolved = { ...options, cacheDir: resolveCacheDir(options.cacheDir) };
  const legacy = legacyTools(resolved);
  const registrations = Layer.mergeAll(
    McpServer.toolkit(projection.toolkit).pipe(Layer.provide(projection.layer)),
    legacyToolLayer(legacy),
  ).pipe(Layer.provide(toolInputAndDeadline(legacy).layerGlobal), Layer.provide(makeLiveLayer(resolved)));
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
