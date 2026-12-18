import { NodeServices } from "@effect/platform-node";
import { Cause, Effect, Exit, Layer } from "effect";
import { Command } from "effect/cli";
import { readFile } from "node:fs/promises";
import { CurrentSurface, decodeToolInput, toCommand, type Capability, type AnyContract } from "../capability/index.js";
import {
  artifactsCapability, callGraphCapability, clearCacheCapability, doctorCapability,
  evalCapability, explainCapability, findCapability, getFileCapability, getIssueCapability, getPrCapability,
  getTreeCapability, planCapability, repoMapCapability, schemaCapability, scoreReposCapability, searchCodeCapability,
  searchIssuesCapability, searchReposCapability, writePlanArtifactCapability,
} from "../core/contracts/index.js";
import { fail, validateCommandFlags } from "./legacy-cli.js";
import { makeLiveLayer, type LiveLayerOptions } from "./layers.js";

const commands = {
  "gh search-code": searchCodeCapability,
  "gh search-repos": searchReposCapability,
  "gh tree": getTreeCapability,
  "gh file": getFileCapability,
  "gh pr": getPrCapability,
  "gh search-issues": searchIssuesCapability,
  "gh issue": getIssueCapability,
  "repo explain": explainCapability,
  "repo map": repoMapCapability,
  "repo call-graph": callGraphCapability,
  "cache clear": clearCacheCapability,
  schema: schemaCapability,
} as const;

const jsonCommands = {
  ...commands,
  plan: planCapability,
  find: findCapability,
  artifacts: artifactsCapability,
  doctor: doctorCapability,
  eval: evalCapability,
  "score-repos": scoreReposCapability,
  "write-plan-artifact": writePlanArtifactCapability,
} as const;

const flags = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
const root = Command.make("research-orchestrator").pipe(Command.withSubcommands([
  Command.make("gh").pipe(Command.withSubcommands([
    toCommand(searchCodeCapability, { name: "search-code", flagName: flags }),
    toCommand(searchReposCapability, { name: "search-repos", flagName: flags }),
    toCommand(getTreeCapability, { name: "tree", flagName: flags }),
    toCommand(getFileCapability, { name: "file", flagName: flags }),
    toCommand(getPrCapability, { name: "pr", flagName: flags }),
    toCommand(searchIssuesCapability, { name: "search-issues", flagName: flags }),
    toCommand(getIssueCapability, { name: "issue", flagName: flags }),
  ])),
  Command.make("repo").pipe(Command.withSubcommands([
    toCommand(explainCapability, { name: "explain", flagName: flags }),
    toCommand(repoMapCapability, { name: "map", flagName: flags }),
    toCommand(callGraphCapability, { name: "call-graph", flagName: flags }),
  ])),
  Command.make("cache").pipe(Command.withSubcommands([
    toCommand(clearCacheCapability, { name: "clear", flagName: flags }),
  ])),
  toCommand(schemaCapability, { name: "schema", flagName: flags }),
  toCommand(scoreReposCapability, { name: "score-repos", flagName: flags }),
  toCommand(writePlanArtifactCapability, { name: "write-plan-artifact", flagName: flags }),
]));

const writeJson = (output: unknown) => process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);

async function runEffect<A, E, R>(effect: Effect.Effect<A, E, R>, layer: Layer.Layer<R>) {
  const result = await Effect.runPromiseExit(Effect.provide(effect, layer));
  if (Exit.isSuccess(result)) return result.value;
  throw Cause.squash(result.cause);
}

function invoke<C extends AnyContract, R>(capability: Capability<C, R>, input: unknown) {
  return Effect.gen(function* () {
    const decoded = yield* decodeToolInput(capability.contract)(input);
    return yield* capability.handler(decoded as C["input"]["Type"]);
  }).pipe(Effect.provideService(CurrentSurface, "cli"));
}

async function readInput(file: string): Promise<unknown> {
  let data: string;
  try {
    if (file === "-") {
      process.stdin.setEncoding("utf8");
      data = "";
      for await (const chunk of process.stdin) data += chunk;
    } else {
      data = await readFile(file, "utf8");
    }
    return JSON.parse(data);
  } catch {
    fail("Could not read --input as JSON.");
  }
}

export async function runCapabilityCli(args: string[], options: LiveLayerOptions): Promise<number> {
  const [first = "", second] = args;
  const grouped = first === "gh" || first === "repo" || first === "cache";
  const command = (grouped ? `${first} ${second ?? ""}` : first ?? "") as keyof typeof jsonCommands;
  const layer = makeLiveLayer(options);
  const inputArgs = args.slice(grouped ? 2 : 1);
  if (inputArgs.includes("--input")) {
    if (!Object.hasOwn(jsonCommands, command)) fail(`unknown command '${command}'`);
    const allowInconclusive = command === "find" && inputArgs.includes("--allow-inconclusive");
    const operands = allowInconclusive ? inputArgs.filter((arg) => arg !== "--allow-inconclusive") : inputArgs;
    if (operands.length !== 2 || operands[0] !== "--input" || !operands[1] || operands[1].startsWith("--")) {
      fail("Use --input <file|-> without command-specific flags.");
    }
    const raw = await readInput(operands[1]);
    const input = command === "find" && options.noCache && typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? { ...raw, noCache: true }
      : raw;
    // The dynamic CLI selection erases the input type. The contract decodes it before invoking the handler.
    const capability = jsonCommands[command];
    const handler: (decoded: never) => Effect.Effect<unknown, unknown, Layer.Success<typeof layer>> = capability.handler;
    const output = await runEffect(decodeToolInput(capability.contract)(input).pipe(
      Effect.flatMap((decoded) => handler(decoded as never)),
      Effect.provideService(CurrentSurface, "cli"),
    ), layer);
    writeJson(output);
    if (command === "doctor") return (output as { ready: boolean }).ready ? 0 : 2;
    if (command === "find") return allowInconclusive || (output as { outcome?: { status: string } }).outcome?.status === "complete" ? 0 : 2;
    return 0;
  }

  const commandArgs = args.slice(1);
  switch (first) {
    case "doctor": {
      validateCommandFlags(commandArgs, "doctor");
      const report = await runEffect(invoke(doctorCapability, {}), layer);
      for (const line of report.lines) process.stdout.write(`${line}\n`);
      return report.ready ? 0 : 2;
    }
    case "eval": {
      const validatedFlags = validateCommandFlags(commandArgs, "eval", { valueFlags: ["out"] });
      const out = validatedFlags.get("out");
      writeJson(await runEffect(invoke(evalCapability, typeof out === "string" ? { outFile: out } : {}), layer));
      return 0;
    }
    case "artifacts": {
      const validatedFlags = validateCommandFlags(commandArgs, "artifacts", { valueFlags: ["run-id", "out"] });
      const runId = validatedFlags.get("run-id");
      const outDir = validatedFlags.get("out");
      if (typeof runId !== "string" || runId.trim() === "") fail("--run-id is required");
      if (typeof outDir !== "string" || outDir.trim() === "") fail("--out is required");
      const result = await runEffect(invoke(artifactsCapability, { runId, outDir }), layer);
      const reasons = result.reasons as string[];
      process.stdout.write(`Research run ${result.runId}\n  status: ${result.status}${reasons.length ? ` (${reasons.join(", ")})` : ""}\n`);
      for (const artifact of result.artifacts as { path: string }[]) process.stdout.write(`${artifact.path}\n`);
      return 0;
    }
    default:
      if (!grouped && !Object.hasOwn(jsonCommands, first)) fail(`unknown command '${first}'`);
      await runEffect(Command.runWith(root, { version: "0.1.0" })(args), Layer.mergeAll(layer, NodeServices.layer));
      return 0;
  }
}
