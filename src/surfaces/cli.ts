import { Schema } from "effect";
import { resolveCacheDir } from "../cache/cacheDir.js";
import { capabilityFailure, sanitizeFailure, capabilityFailureSchema } from "../core/contracts/failure.js";
import { redactLocalArtifactText } from "../core/redact.js";
import { loadKitEnv } from "../kitEnv.js";
import { commandFind, commandPlan, fail, HELP, parseArgs, UsageError, validateCommandFlags } from "./legacy-cli.js";
import type { LiveLayerOptions } from "./layers.js";

export { planRequest, runBriefInput } from "./legacy-cli.js";

const decodeFailure = Schema.decodeUnknownOption(capabilityFailureSchema);

function extractSurfaceOptions(argv: string[]) {
  const args: string[] = [];
  const options: LiveLayerOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--cache-dir" || arg.startsWith("--cache-dir=")) {
      const path = arg === "--cache-dir" ? argv[++i] : arg.slice("--cache-dir=".length);
      if (!path || path.startsWith("--")) fail("--cache-dir requires a directory");
      options.cacheDir = path;
    } else if (arg === "--no-cache") {
      options.noCache = true;
    } else if (arg.startsWith("--no-cache=")) {
      fail("--no-cache does not take a value");
    } else {
      args.push(arg);
    }
  }
  return { args, options: { ...options, cacheDir: resolveCacheDir(options.cacheDir) } };
}

export async function runCli(argv: string[]): Promise<number> {
  try {
    const envStatus = loadKitEnv();
    const { args, options } = extractSurfaceOptions(argv);
    options.envStatus = envStatus;
    const [initial] = args;
    const parsed = parseArgs(args);
    const first = initial?.startsWith("--") && initial !== "--help" ? parsed.command : initial;
    const grouped = first === "gh" || first === "repo" || first === "cache";
    if (!first || first === "help" || first === "--help" || (!grouped && first !== "schema" && parsed.flags.has("help"))) {
      process.stdout.write(HELP);
      return first || parsed.flags.has("help") ? 0 : 1;
    }

    const usesJson = args.includes("--input");
    if (!usesJson) {
      const commandIndex = args.indexOf(first);
      const commandArgs = commandIndex === -1 ? args : [...args.slice(0, commandIndex), ...args.slice(commandIndex + 1)];
      switch (first) {
        case "doctor": {
          validateCommandFlags(commandArgs, "doctor");
          const { runDoctor } = await import("../doctor.js");
          return await runDoctor(options.envStatus) ? 0 : 2;
        }
        case "plan": {
          const flags = validateCommandFlags(commandArgs, "plan", {
            valueFlags: ["request", "brief", "submit", "out"],
          });
          await commandPlan(flags);
          return 0;
        }
        case "find": {
          const flags = validateCommandFlags(commandArgs, "find", {
            valueFlags: ["goal", "brief", "resume", "slug", "out", "mode", "max-candidates", "max-repos-to-prove", "deadline-minutes", "budget"],
            booleanFlags: ["mock", "allow-inconclusive"],
          });
          return await commandFind(flags, options);
        }
        case "mcp": {
          validateCommandFlags(commandArgs, "mcp");
          const { startServer } = await import("./mcp.js");
          await startServer(options);
          return 0;
        }
      }
    }
    const { runCapabilityCli } = await import("./capability-cli.js");
    return await runCapabilityCli(first === initial ? args : [first, ...args.filter((arg) => arg !== first)], options);
  } catch (error) {
    if (error instanceof UsageError || Schema.isSchemaError(error)) {
      process.stderr.write(`error: ${redactLocalArtifactText(error.message)}\n${error instanceof UsageError ? `\n${HELP}` : ""}`);
    } else {
      const decoded = decodeFailure(error);
      const failure = decoded._tag === "Some" ? sanitizeFailure(decoded.value) : capabilityFailure(error);
      process.stderr.write(`error [${failure.code}]: ${failure.message}\n${failure.suggestedAction ? `hint: ${failure.suggestedAction}\n` : ""}`);
    }
    return 1;
  }
}
