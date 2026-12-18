import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DeepWikiExplainer, type DeepWikiExplainerConfig } from "./DeepWikiExplainer.js";
import { ResearchError } from "../core/errors.js";

/**
 * End-to-end wiring for the DeepWiki enrichment bridge (docs/05).
 *
 * The orchestrator never embeds MCP clients. A host can configure the live
 * DeepWiki bridge three ways, in precedence order:
 *
 * 1. Explicitly, per call: `new DeepWikiExplainer({ askQuestion })`.
 * 2. Programmatically, per process: `setDeepWikiAskQuestion(ask)` before
 *    running the CLI/MCP entry points.
 * 3. Via environment: `RESEARCH_DEEPWIKI_BRIDGE` points at an ES module that
 *    exports the bridge function (default export, `askQuestion`, or a
 *    `createAskQuestion` factory — see the loader below).
 */

export const DEEPWIKI_BRIDGE_ENV = "RESEARCH_DEEPWIKI_BRIDGE";

export const DEEPWIKI_WIRING_HINT =
  "Wire a DeepWiki bridge: pass askQuestion to new DeepWikiExplainer({ askQuestion }), " +
  "call setDeepWikiAskQuestion(ask) from host code, or set " +
  `${DEEPWIKI_BRIDGE_ENV}=<path to a module exporting an askQuestion(repo, question) function> ` +
  "(default export, `askQuestion`, or a `createAskQuestion` factory). " +
  "DeepWiki is enrichment only; the exact-evidence GitHub fallback is always available.";

export type DeepWikiAskQuestion = NonNullable<DeepWikiExplainerConfig["askQuestion"]>;

let registeredDeepWikiAsk: DeepWikiAskQuestion | undefined;

/** Programmatic entry point: register a process-wide DeepWiki bridge. */
export function setDeepWikiAskQuestion(ask: DeepWikiAskQuestion | undefined): void {
  registeredDeepWikiAsk = ask;
}

export function getDeepWikiAskQuestion(): DeepWikiAskQuestion | undefined {
  return registeredDeepWikiAsk;
}

async function loadBridgeModule(spec: string, envName: string): Promise<Record<string, unknown>> {
  const url = /^(file|node|data|https?):/.test(spec)
    ? spec
    : pathToFileURL(isAbsolute(spec) ? spec : resolve(spec)).href;
  try {
    return (await import(url)) as Record<string, unknown>;
  } catch {
    throw new ResearchError(
      "provider_not_configured",
      `Could not load the module named by ${envName}. Check its path and build.`,
      { recoverable: true, suggestedAction: `Fix or unset ${envName}.` },
    );
  }
}

async function bridgeFunctionFromModule(
  mod: Record<string, unknown>,
  factoryName: string,
  namedExport: string,
  envName: string,
): Promise<(...args: never[]) => Promise<unknown>> {
  const factory = mod[factoryName];
  if (typeof factory === "function") {
    const created: unknown = await (factory as () => unknown)();
    if (typeof created === "function") return created as (...args: never[]) => Promise<unknown>;
    throw new ResearchError(
      "provider_not_configured",
      `${envName} module's ${factoryName}() did not return a function.`,
      { recoverable: true, suggestedAction: `Return the bridge function from ${factoryName}().` },
    );
  }
  const direct = [mod.default, mod[namedExport]].find((v) => typeof v === "function");
  if (direct) return direct as (...args: never[]) => Promise<unknown>;
  throw new ResearchError(
    "provider_not_configured",
    `${envName} module does not export a bridge function.`,
    {
      recoverable: true,
      suggestedAction: `Export the bridge as the default export, as \`${namedExport}\`, or via a \`${factoryName}\` factory.`,
    },
  );
}

/** Load a DeepWiki askQuestion bridge from RESEARCH_DEEPWIKI_BRIDGE, if set. */
export async function loadDeepWikiAskQuestionFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<DeepWikiAskQuestion | undefined> {
  const spec = env[DEEPWIKI_BRIDGE_ENV];
  if (!spec || spec.trim() === "") return undefined;
  const mod = await loadBridgeModule(spec.trim(), DEEPWIKI_BRIDGE_ENV);
  return (await bridgeFunctionFromModule(
    mod,
    "createAskQuestion",
    "askQuestion",
    DEEPWIKI_BRIDGE_ENV,
  )) as DeepWikiAskQuestion;
}

export interface ResolveDeepWikiExplainerOptions {
  askQuestion?: DeepWikiAskQuestion;
  env?: NodeJS.ProcessEnv;
  config?: Omit<DeepWikiExplainerConfig, "askQuestion">;
}

/**
 * Resolve a DeepWikiExplainer from explicit config, the programmatic
 * registry, or the environment bridge. An unconfigured explainer is still
 * returned (it reports available:false) so callers can fall back cleanly.
 */
export async function resolveDeepWikiExplainer(
  options: ResolveDeepWikiExplainerOptions = {},
): Promise<DeepWikiExplainer> {
  const askQuestion =
    options.askQuestion ??
    registeredDeepWikiAsk ??
    (await loadDeepWikiAskQuestionFromEnv(options.env));
  return new DeepWikiExplainer({ ...options.config, askQuestion });
}
