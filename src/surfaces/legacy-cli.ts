import { executeBrief, type ExecuteBriefDeps } from "../core/brief/executeBrief.js";
import { draftBriefFromGoal } from "../core/brief/draftBriefFromGoal.js";
import { describeBudgets, parseBudgetFlag, type BudgetOverrides } from "../core/brief/runBudgets.js";
import { validateBrief } from "../core/brief/validateBrief.js";
import { reviseBrief } from "../core/brief/reviseBrief.js";
import { addLocalArtifactFingerprints } from "../core/brief/localArtifacts.js";
import { FileResearchCache } from "../cache/FileResearchCache.js";
import { findImplementations, loadFindParent } from "../core/contracts/findImplementations.js";
import { ResearchError } from "../core/errors.js";
import { readFile, writeFile } from "node:fs/promises";
import type { LiveLayerOptions } from "./layers.js";

export const HELP = `research-orchestrator — grounded implementation research

Usage:
  research-orchestrator doctor
  research-orchestrator find --goal "<goal>" --out <dir> [options]
  research-orchestrator plan --request <request.json> --out <brief.json>
  research-orchestrator plan --brief <draft.json> --submit <submission.json> --out <revised.json>
  research-orchestrator find --brief <brief.json> --out <dir> [options]
  research-orchestrator find --resume <run-id> --brief <brief.json> --out <dir> [options]
  research-orchestrator artifacts --run-id <id> --out <dir>
  research-orchestrator eval [--out <file.json>]
  research-orchestrator gh search-code --query <query> [--limit <n>]
  research-orchestrator gh search-repos --query <query> [--language <language>] [--max-results <n>]
  research-orchestrator gh tree --repo <owner/name> [--ref <ref>]
  research-orchestrator gh file --repo <owner/name> --path <path> [--ref <ref>]
                           [--start-line <n>] [--end-line <n>] [--match <text>] [--view raw|slice|symbols]
  research-orchestrator gh pr --repo <owner/name> --number <n>
  research-orchestrator gh search-issues --query <query> [--repo <owner/name>] [--max-results <n>]
  research-orchestrator gh issue --repo <owner/name> --number <n>
  research-orchestrator repo explain --repo <owner/name> --question <question> [--ref <ref>] [--allow-private]
  research-orchestrator repo map (--path <dir> | --repo <owner/name> --ref <sha40>)
                                 [--focus-paths <json>] [--query-terms <json>] [--max-lines <n>] [--max-tokens <n>]
  research-orchestrator repo call-graph (--path <dir> | --repo <owner/name> --ref <sha40>)
  research-orchestrator cache clear [--repo <owner/name>] [--include-quota]
  research-orchestrator schema [--view summary|full]
  research-orchestrator mcp
  research-orchestrator --help

find options:
  --goal <string>            Research goal (compatibility adapter)
  --brief <file>             Validated structured research brief
  --resume <run-id>          Continue from a prior run; requires --brief
  --out <dir>                Output directory for artifacts (required)
  --mock                     Use the deterministic mock provider (no network)
  --mode <mode>              mock | octocode | github | gh (default: mock)
  --max-candidates <n>       Cap candidate repos (default: 40 live, 25 mock)
  --max-repos-to-prove <n>   Cap deep proof reads
  --deadline-minutes <n>     Wall-clock limit for the run (live default: 30; mock: 1)
  --budget <k=n,...>         Override run budgets (live defaults: queryUnits=32 fileReads=150
                             fileReadsPerRepo=16; mock uses the brief defaults 16/48/12)
                             (keys: maxQuestions queryUnits reconnaissanceReads fileReads
                             fileReadsPerRepo refinementRounds refinementProbes deadlineMs)
  --no-cache                 Disable the evidence cache and skip saving the run
  --allow-inconclusive       Exit 0 for any non-complete outcome (default: exit 2)

shared options:
  --cache-dir <dir>          Cache directory (default: .research-cache in the current directory)
  --input <file|->           Read capability input as JSON from a file or stdin

artifacts options:
  --run-id <id>              Load a cached run and render its artifacts
  --out <dir>                Output directory for artifacts

environment:
  (the kit's own .env is auto-loaded from the kit root; explicit env vars win)
  RESEARCH_OCTOCODE_BRIDGE   Module exporting an OctocodeToolCaller; enables --mode octocode
  RESEARCH_DEEPWIKI_BRIDGE   Module exporting askQuestion(repo, question); enables DeepWiki enrichment
  GITHUB_TOKEN/GH_TOKEN      Or gh auth login; enables live GitHub providers

Examples:
  research-orchestrator find \\
    --goal "Next.js + Convex app with email magic links via Resend" \\
    --out .research/next-convex-magic-link \\
    --mock
`;

interface ParsedArgs {
  command: string | undefined;
  flags: Map<string, string | boolean>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  let command: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags.set(key, next);
        i += 1;
      } else {
        flags.set(key, true);
      }
    } else if (!command) {
      command = arg;
    }
  }
  return { command, flags };
}

export class UsageError extends Error {}

export function fail(message: string): never {
  throw new UsageError(message);
}

export interface CommandFlagSpec {
  readonly valueFlags?: readonly string[];
  readonly booleanFlags?: readonly string[];
}

export function validateCommandFlags(
  args: readonly string[],
  command: string,
  spec: CommandFlagSpec = {},
): Map<string, string | boolean> {
  const valueSet = new Set(spec.valueFlags ?? []);
  const booleanSet = new Set(spec.booleanFlags ?? []);
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      fail(`unexpected argument '${arg}' for ${command}`);
    }
    const eqIndex = arg.indexOf("=");
    const key = eqIndex === -1 ? arg.slice(2) : arg.slice(2, eqIndex);
    if (!key) fail(`invalid flag '${arg}' for ${command}`);
    if (booleanSet.has(key)) {
      if (eqIndex !== -1) fail(`--${key} does not take a value`);
      flags.set(key, true);
      continue;
    }
    if (valueSet.has(key)) {
      if (eqIndex !== -1) {
        const inline = arg.slice(eqIndex + 1);
        if (!inline || inline.startsWith("--")) fail(`--${key} requires a value`);
        flags.set(key, inline);
      } else {
        const next = args[i + 1];
        if (next === undefined || next.startsWith("--")) fail(`--${key} requires a value`);
        flags.set(key, next);
        i += 1;
      }
      continue;
    }
    fail(`unknown option '--${key}' for ${command}`);
  }
  return flags;
}

export async function commandFind(flags: Map<string, string | boolean>, options: LiveLayerOptions): Promise<number> {
  const goal = flags.get("goal");
  const briefPath = flags.get("brief");
  const resumeId = flags.get("resume");
  const out = flags.get("out");
  if ((typeof goal !== "string" || goal.trim() === "") && typeof briefPath !== "string") fail("--goal or --brief is required");
  if (typeof briefPath === "string" && (typeof goal === "string" || (typeof resumeId !== "string" && flags.has("resume")))) fail("Use --brief alone, or pair --resume with --brief");
  if (typeof resumeId === "string" && typeof briefPath !== "string") fail("--resume requires --brief");
  if (typeof out !== "string" || out.trim() === "") fail("--out is required");

  const mode = flags.get("mock") === true ? "mock" : flags.get("mode") ?? "mock";
  if (mode !== "mock" && mode !== "octocode" && mode !== "github" && mode !== "gh") {
    fail(`unknown --mode '${mode}' (expected mock | octocode | github | gh)`);
  }
  const budgetOverrides = budgetOverridesFromFlags(flags);
  const maxCandidates = intFlag(flags, "max-candidates");
  const maxReposToProve = intFlag(flags, "max-repos-to-prove");
  const runs = new FileResearchCache(options.cacheDir);

  let brief;
  if (typeof briefPath === "string") {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(briefPath, "utf8"));
    } catch {
      throw new ResearchError("invalid_brief", "Could not read brief JSON.");
    }
    const validated = validateBrief(raw);
    if (validated.issues.length) {
      throw new ResearchError("invalid_brief", validated.issues.map((issue) => issue.code).join(", "));
    }
    brief = validated.brief;
  }

  const resumeRun = typeof resumeId === "string"
    ? await loadFindParent(runs, resumeId, mode === "gh" ? "github" : mode, brief?.id)
    : undefined;
  const { resolveManagedEvidenceProvider } = await import("./layers.js");
  const managed = await resolveManagedEvidenceProvider({ ...options, mode, pinRevisions: mode === "octocode" });
  try {
    const run = await findImplementations({
      ...(brief ? { brief } : { goal: String(goal) }),
      ...(typeof resumeId === "string" ? { resumeRunId: resumeId } : {}),
      mode, budgetOverrides, maxCandidates, maxReposToProve, outDir: out, noCache: options.noCache,
    }, {
      provider: managed.provider, runs, resumeRun,
      onBudgets: (budgets) => process.stderr.write(`[research-orchestrator] budgets: ${describeBudgets(budgets)}\n`),
    });
    const status = run.outcome ?? { status: "inconclusive", reasons: [] };
    process.stdout.write(`Research run ${run.runId} (${mode} mode${run.evidenceOrigin === "synthetic_mock" ? ", SYNTHETIC MOCK FIXTURE" : ""})\n`);
    process.stdout.write(`  status: ${status.status}${status.reasons.length ? ` (${status.reasons.join(", ")})` : ""}\n`);
    process.stdout.write(`  candidates: ${run.candidates.length}  selected: ${run.selectedRepos.length}  anchors: ${run.evidence.length}\n`);
    if (mode === "octocode" && status.status !== "complete" && status.reasons.includes("provider_transport_failed")) {
      process.stdout.write("  hint: An Octocode request failed. Check doctor. If unavailable, use the same brief with --mode github, a new --out directory and no --resume.\n");
    }
    for (const warning of run.warnings) process.stdout.write(`  warning: ${warning}\n`);
    if (run.budgetLedger?.cancelled) {
      process.stdout.write(`  warning: run deadline (${describeBudgets(run.budgetLedger.limits).split(",")[0]}) reached before research finished; raise it with --deadline-minutes <n>, or continue with --resume ${run.runId} --brief <brief.json>\n`);
    }
    process.stdout.write("Artifacts:\n");
    for (const artifact of run.artifacts ?? []) process.stdout.write(`  ${artifact.path}\n`);
    return status.status !== "complete" && flags.get("allow-inconclusive") !== true ? 2 : 0;
  } finally {
    await managed.close();
  }
}

export async function commandPlan(flags: Map<string, string | boolean>): Promise<void> {
  const requestPath = flags.get("request");
  const briefPath = flags.get("brief");
  const submitPath = flags.get("submit");
  const outPath = flags.get("out");
  if (!(typeof requestPath === "string" && requestPath.trim()) && !(typeof briefPath === "string" && typeof submitPath === "string")) fail("--request or --brief with --submit is required");
  if ((typeof briefPath === "string") !== (typeof submitPath === "string")) fail("--brief and --submit must be provided together");
  if (typeof outPath !== "string" || outPath.trim() === "") fail("--out is required");
  let validation: ReturnType<typeof planRequest>;
  if (typeof briefPath === "string" && typeof submitPath === "string") {
    try {
      const [rawBrief, submission] = await Promise.all([readFile(briefPath, "utf8"), readFile(submitPath, "utf8")]);
      validation = reviseBrief(JSON.parse(rawBrief), JSON.parse(submission));
    } catch (error) {
      throw new ResearchError("invalid_submission", "Could not read brief or submission JSON.");
    }
  } else {
    let request: Record<string, unknown>;
    try { request = JSON.parse(await readFile(String(requestPath), "utf8")) as Record<string, unknown>; } catch (error) {
      throw new ResearchError("invalid_request", "Could not read request JSON.");
    }
    if (typeof request.goal !== "string" || !request.goal.trim()) fail("request.goal must be a non-empty string");
    try {
      request = await addLocalArtifactFingerprints(request, process.cwd(), {
        requestPath: String(requestPath),
        onSelfReference: () => process.stderr.write("warning: ignored the request file in localArtifacts. List only actual source or config files.\n"),
      });
    } catch (error) {
      throw new ResearchError("local_artifact_unavailable", (error as Error).message);
    }
    validation = planRequest(request);
  }
  if (validation.issues.length) {
    throw new ResearchError("invalid_brief", validation.issues.map((issue) => issue.code).join(", "));
  }
  const brief = validation.brief;
  const result = {
    brief,
    readiness: brief.readiness,
    requestedVocabularyWork: brief.lookupNeeds ?? [],
    researchPerformed: false,
  };
  await writeFile(outPath, `${JSON.stringify(brief, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

export function planRequest(request: Record<string, unknown>, deps: { draftBriefFromGoal?: typeof draftBriefFromGoal; validateBrief?: typeof validateBrief } = {}) {
  if (typeof request.goal !== "string" || !request.goal.trim()) fail("request.goal must be a non-empty string");
  const hints = { ...request } as Partial<import("../schemas/researchBrief.js").ResearchBrief>;
  delete (hints as Record<string, unknown>).goal;
  return (deps.validateBrief ?? validateBrief)((deps.draftBriefFromGoal ?? draftBriefFromGoal)(request.goal, hints));
}

export function runBriefInput(brief: import("../schemas/researchBrief.js").ResearchBrief, deps: ExecuteBriefDeps) {
  return executeBrief(brief, deps);
}

/** Operator budget overrides: --deadline-minutes <n> and --budget key=n[,key=n]. */
function budgetOverridesFromFlags(flags: Map<string, string | boolean>): BudgetOverrides {
  let overrides: BudgetOverrides = {};
  const budget = flags.get("budget");
  if (budget === true) fail("--budget requires key=integer[,key=integer]");
  if (typeof budget === "string") {
    try { overrides = parseBudgetFlag(budget); } catch (error) { fail((error as Error).message); }
  }
  const minutes = flags.get("deadline-minutes");
  if (minutes !== undefined) {
    const parsed = typeof minutes === "string" ? Number(minutes) : Number.NaN;
    if (!Number.isFinite(parsed) || parsed <= 0) fail("--deadline-minutes must be a positive number");
    overrides.deadlineMs = Math.round(parsed * 60_000);
  }
  return overrides;
}

function intFlag(flags: Map<string, string | boolean>, key: string): number | undefined {
  const value = flags.get(key);
  if (typeof value !== "string") return undefined;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed <= 0) fail(`--${key} must be a positive integer`);
  return parsed;
}
