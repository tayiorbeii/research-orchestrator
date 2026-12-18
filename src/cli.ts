#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export { planRequest, runBriefInput } from "./surfaces/legacy-cli.js";

// The installed binary can invoke this entry point through a symlink.
function isEntryPoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function main(argv: string[]) {
  // Keep the standard preflight usable even when live runtime dependencies are missing.
  if (argv.length === 1 && argv[0] === "doctor") {
    const [{ runDoctor }, { loadKitEnv }] = await Promise.all([import("./doctor.js"), import("./kitEnv.js")]);
    return (await runDoctor(loadKitEnv())) ? 0 : 2;
  }
  const { runCli } = await import("./surfaces/cli.js");
  return runCli(argv);
}

if (isEntryPoint()) {
  void main(process.argv.slice(2)).catch(() => {
    process.stderr.write("error: The command could not be started.\n");
    return 1;
  }).then(async (code) => {
    // A configured stdio bridge can own a child process after a one-shot command.
    await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
    await new Promise<void>((resolve) => process.stderr.write("", () => resolve()));
    process.exit(code);
  });
}
