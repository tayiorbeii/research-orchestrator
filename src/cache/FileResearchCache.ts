import { decodeSync } from "../schemas/schemaHelpers.js";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolveCacheDir } from "./cacheDir.js";
import { join } from "node:path";
import type { ResearchRun } from "../schemas/index.js";
import { ResearchRunSchema, ResearchRunV2Schema, detectRunVersion } from "../schemas/index.js";
import { redactObject, redactResearchRun } from "../core/redact.js";
import {
  EVIDENCE_POLICY_VERSION,
  LEGACY_EVIDENCE_POLICY_VERSION,
  downgradeImportedAnchor,
  downgradeImportedScore,
} from "../core/evidencePolicy.js";
import {
  LEGACY_MIGRATED_PROVIDER,
  ResearchCacheReadError,
  type RepoVisibilityState,
  type SaveRunOptions,
} from "../core/ports/ResearchRuntime.js";

export { ResearchCacheReadError } from "../core/ports/ResearchRuntime.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function migrateLegacyProvider(value: unknown): unknown {
  return value === "octocode" ? "github" : value;
}

function migrateLegacyExplanationSource(value: unknown): unknown {
  return value === "octocode_fallback" ? "github_fallback" : value;
}

function migrateLegacyAnchor(anchor: unknown): unknown {
  if (!isRecord(anchor)) return anchor;
  const provider = migrateLegacyProvider(anchor.provider);
  return provider === anchor.provider ? anchor : { ...anchor, provider };
}

function migrateLegacyAnchors(anchors: unknown): unknown {
  return Array.isArray(anchors) ? anchors.map(migrateLegacyAnchor) : anchors;
}

function migrateLegacySignals(signals: unknown, field: "evidence"): unknown {
  if (!Array.isArray(signals)) return signals;
  return signals.map((signal) => {
    if (!isRecord(signal) || !(field in signal)) return signal;
    return { ...signal, [field]: migrateLegacyAnchors(signal[field]) };
  });
}

function migrateLegacyExplanation(explanation: unknown): unknown {
  if (!isRecord(explanation)) return explanation;
  const source = migrateLegacyExplanationSource(explanation.source);
  const answers = Array.isArray(explanation.answers)
    ? explanation.answers.map((answer) => {
        if (!isRecord(answer) || !("evidence" in answer)) return answer;
        return { ...answer, evidence: migrateLegacyAnchors(answer.evidence) };
      })
    : explanation.answers;
  const implementationMap = isRecord(explanation.implementationMap) && Array.isArray(explanation.implementationMap.files)
    ? {
        ...explanation.implementationMap,
        files: explanation.implementationMap.files.map((file) => {
          if (!isRecord(file) || !("evidence" in file)) return file;
          return { ...file, evidence: migrateLegacyAnchors(file.evidence) };
        }),
      }
    : explanation.implementationMap;
  return {
    ...explanation,
    source,
    ...("answers" in explanation ? { answers } : {}),
    ...("implementationMap" in explanation ? { implementationMap } : {}),
  };
}

/**
 * Pure, non-mutating read-time migration for legacy cached runs created before
 * Octocode removal. Maps `"octocode"` -> `"github"` and `"octocode_fallback"`
 * -> `"github_fallback"` in memory without touching files on disk.
 */
export function migrateLegacyCachedRun(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const out: Record<string, unknown> = { ...raw };
  if ("providerName" in raw) {
    out.providerName = migrateLegacyProvider(raw.providerName);
  }
  if (Array.isArray(raw.observations)) {
    out.observations = raw.observations.map((observation) => {
      if (!isRecord(observation)) return observation;
      return {
        ...observation,
        ...("provider" in observation ? { provider: migrateLegacyProvider(observation.provider) } : {}),
        ...("anchor" in observation ? { anchor: migrateLegacyAnchor(observation.anchor) } : {}),
      };
    });
  }
  if (Array.isArray(raw.candidates)) {
    out.candidates = raw.candidates.map((candidate) => {
      if (!isRecord(candidate) || !("candidateSignals" in candidate)) return candidate;
      return {
        ...candidate,
        candidateSignals: migrateLegacySignals(candidate.candidateSignals, "evidence"),
      };
    });
  }
  if (Array.isArray(raw.scoredCandidates)) {
    out.scoredCandidates = raw.scoredCandidates.map((scored) => {
      if (!isRecord(scored)) return scored;
      return {
        ...scored,
        ...("positiveSignals" in scored ? { positiveSignals: migrateLegacySignals(scored.positiveSignals, "evidence") } : {}),
        ...("negativeSignals" in scored ? { negativeSignals: migrateLegacySignals(scored.negativeSignals, "evidence") } : {}),
      };
    });
  }
  if (Array.isArray(raw.explanations)) {
    out.explanations = raw.explanations.map(migrateLegacyExplanation);
  }
  if (Array.isArray(raw.explanationResults)) {
    out.explanationResults = raw.explanationResults.map((entry) => {
      if (!isRecord(entry) || !isRecord(entry.explanation)) return entry;
      return {
        ...entry,
        explanation: migrateLegacyExplanation(entry.explanation),
      };
    });
  }
  return out;
}

/**
 * File-based research-run cache (docs/01_architecture.md §9).
 *
 * <cache-dir>/
 *   runs/<run-id>.json
 *   repos/owner__repo.json
 *   features/<feature-key>.json
 *
 * Persisted observations contain redacted source excerpts (large reads are
 * reduced to bounded context); raw provider responses are not cached.
 */
export class FileResearchCache {
  constructor(
    private readonly rootDir: string = resolveCacheDir(),
    private readonly options: { persistPrivateEvidence?: boolean } = {},
  ) {}

  private path(...segments: string[]): string {
    return join(this.rootDir, ...segments);
  }

  async saveRun(run: ResearchRun, options: SaveRunOptions = {}): Promise<string> {
    const allowPrivate = options.persistPrivateEvidence ?? this.options.persistPrivateEvidence ?? false;
    if (!allowPrivate && !canPersistRun(run, options.repoVisibility)) {
      return "";
    }
    const completeRun = run.schemaVersion === 2 ? decodeSync(ResearchRunV2Schema, run) : run;
    const sanitizedRun = sanitizeRunExplanationsForSave(completeRun);
    const versionedRun = {
      ...sanitizedRun,
      ...("parentRunId" in run && typeof run.parentRunId === "string" ? { parentRunId: run.parentRunId } : {}),
      evidencePolicyVersion: sanitizedRun.evidencePolicyVersion ?? LEGACY_EVIDENCE_POLICY_VERSION,
      evidenceOrigin: sanitizedRun.evidenceOrigin ?? "legacy_unvalidated" as const,
    };
    const dir = this.path("runs");
    await prepareWriteDirectory(dir);
    const file = join(dir, `${sanitize(run.id)}.json`);
    await writeJson(file, redactResearchRun(versionedRun as ResearchRun));
    await this.indexFeature(versionedRun);
    return file;
  }

  async loadRun(runId: string): Promise<ResearchRun> {
    const result = await this.loadRunDetailed(runId);
    if (result.status === "ok" || result.status === "legacy_v1") return result.run;
    throw new ResearchCacheReadError(result.status, result.message);
  }

  async loadRunDetailed(runId: string): Promise<
    | { status: "ok"; run: ResearchRun }
    | { status: "legacy_v1"; run: ResearchRun }
    | { status: "not_found"; message: string }
    | { status: "corrupt_json"; message: string }
    | { status: "unknown_schema_version"; message: string }
  > {
    let raw: string;
    try {
      raw = await readFile(this.path("runs", `${sanitize(runId)}.json`), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "not_found", message: `Research run ${runId} was not found.` };
      return { status: "corrupt_json", message: `Could not read cached run ${runId}: ${(error as Error).message}` };
    }
    let decoded: unknown;
    try { decoded = JSON.parse(raw); } catch {
      return { status: "corrupt_json", message: `Cached run ${runId} contains invalid JSON.` };
    }
    const version = detectRunVersion(decoded);
    if (version === "unknown") return { status: "unknown_schema_version", message: `Cached run ${runId} has an unknown schema version or envelope.` };
    const migrated = migrateLegacyCachedRun(decoded);
    try {
      const parsed = version === "v2" ? decodeSync(ResearchRunV2Schema, migrated) : decodeSync(ResearchRunSchema, migrated);
      const currentRun = version === "v2" || (version === "v1" && parsed.evidencePolicyVersion === EVIDENCE_POLICY_VERSION);
      // Trust boundary: cache records are engine-written; caller inputs are downgraded at MCP boundaries (§5.5).
      // Legacy normalization is a read-only view; never rewrite original bytes.
      const run = {
        ...parsed,
        ...(typeof (migrated as Record<string, unknown>).parentRunId === "string" ? { parentRunId: (migrated as Record<string, unknown>).parentRunId } : {}),
        evidencePolicyVersion: currentRun ? parsed.evidencePolicyVersion : LEGACY_EVIDENCE_POLICY_VERSION,
        evidenceOrigin: parsed.evidenceOrigin ?? LEGACY_EVIDENCE_POLICY_VERSION,
        scoredCandidates: currentRun
          ? parsed.scoredCandidates
          : parsed.scoredCandidates.map(downgradeImportedScore),
        candidates: parsed.candidates.map((candidate) => ({
          ...candidate,
          candidateSignals: candidate.candidateSignals.map((signal) => ({
            ...signal,
            confidence: currentRun ? signal.confidence : Math.min(signal.confidence, 0.49),
            evidence: signal.evidence?.map((anchor) =>
              currentRun && anchor.evidencePolicyVersion === EVIDENCE_POLICY_VERSION
                ? anchor
                : downgradeImportedAnchor(anchor),
            ),
          })),
        })),
        explanations: parsed.explanations.map((explanation) => normalizeExplanation(explanation, currentRun)),
        ...(parsed.explanationResults
          ? {
              explanationResults: parsed.explanationResults.map((result) =>
                result.status === "succeeded"
                  ? { ...result, explanation: normalizeExplanation(result.explanation, currentRun) }
                  : result,
              ),
            }
          : {}),
      } as ResearchRun;
      if (isRecord(decoded) && typeof decoded.providerName === "string" && isRecord(migrated) && decoded.providerName !== migrated.providerName) {
        Object.defineProperty(run, LEGACY_MIGRATED_PROVIDER, {
          value: decoded.providerName,
          enumerable: false,
        });
      }
      return version === "v1" ? { status: "legacy_v1", run } : { status: "ok", run };
    } catch (error) {
      return { status: "corrupt_json", message: `Cached run ${runId} does not match its schema: ${(error as Error).message}` };
    }
  }

  async saveRepoNotes(
    repo: string,
    notes: unknown,
    options: { repoIsPrivate?: boolean; persistPrivateEvidence?: boolean } = {},
  ): Promise<string> {
    const allow = options.persistPrivateEvidence ?? this.options.persistPrivateEvidence ?? false;
    if (!allow && options.repoIsPrivate !== false) {
      return "";
    }
    const dir = this.path("repos");
    await prepareWriteDirectory(dir);
    const file = join(dir, `${sanitize(repo.replace("/", "__"))}.json`);
    await writeJson(file, redactObject(notes));
    return file;
  }

  async loadRepoNotes(repo: string): Promise<unknown | undefined> {
    try {
      const raw = await readFile(
        this.path("repos", `${sanitize(repo.replace("/", "__"))}.json`),
        "utf8",
      );
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }

  private async indexFeature(run: ResearchRun): Promise<void> {
    const dir = this.path("features");
    await prepareWriteDirectory(dir);
    const file = join(dir, `${sanitize(run.featureSpec.featureKey)}.json`);
    const [{ DatabaseSync }, { withImmediateTransaction }] = await Promise.all([
      import("node:sqlite"), import("../adapters/sqlite-store/db.js"),
    ]);
    // SQLite releases the cross-process lock when its owner exits, including
    // after a crash. The index remains readable as JSON without the database.
    const lock = new DatabaseSync(join(dir, ".index-lock.sqlite"), { timeout: 2_000 });
    try {
      withImmediateTransaction(lock, () => {
        const index = readFeatureIndex(file);
        if (index.runs.includes(run.id)) return;
        index.runs.push(run.id);
        const temporary = temporaryPath(file);
        try {
          writeFileSync(temporary, JSON.stringify(index, null, 2), { flag: "wx", mode: 0o600 });
          renameSync(temporary, file);
        } finally {
          rmSync(temporary, { force: true });
        }
      });
    } finally {
      lock.close();
    }
  }

  async clear(): Promise<void> {
    await rm(this.rootDir, { recursive: true, force: true });
  }
}

function readFeatureIndex(file: string): { runs: string[] } {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as { runs: string[] };
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { runs: [] };
  }
}

function temporaryPath(file: string): string {
  return `${file}.${process.pid}.${randomUUID()}.tmp`;
}

// The optional prefix follows sanitize() and the JSON writer's PID suffix.
// Older writers used just a dot-prefixed UUID with the same .tmp suffix.
const WRITER_TEMP_FILE = /^(?:[a-zA-Z0-9._-]*\.json\.[1-9]\d*)?\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;

async function prepareWriteDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const cutoff = Date.now() - 10 * 60_000;
  const names = await readdir(dir).catch(() => []);
  for (const name of names) {
    if (!WRITER_TEMP_FILE.test(name)) continue;
    const path = join(dir, name);
    try {
      const stat = await lstat(path);
      if (stat.isFile() && stat.mtimeMs < cutoff) await rm(path, { force: true });
    } catch {
      // Another save can move or remove a sibling while cleanup runs.
    }
  }
}

async function writeJson(file: string, data: unknown): Promise<void> {
  const temporary = temporaryPath(file);
  try {
    await writeFile(temporary, JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

function stripEnrichmentConfidence(
  explanation: ResearchRun["explanations"][number],
): ResearchRun["explanations"][number] {
  const stripEnrichment = explanation.source === "deepwiki" || explanation.source === "hybrid";
  return {
    ...explanation,
    answers: explanation.answers.map((answer) => {
      if (!stripEnrichment && answer.source !== "deepwiki" && answer.source !== "hybrid") return answer;
      const { confidence: _dropped, ...rest } = answer;
      return rest;
    }),
  };
}

function sanitizeRunExplanationsForSave(run: ResearchRun): ResearchRun {
  return {
    ...run,
    explanations: run.explanations.map(stripEnrichmentConfidence),
    ...(run.explanationResults
      ? {
          explanationResults: run.explanationResults.map((result) =>
            result.status === "succeeded"
              ? { ...result, explanation: stripEnrichmentConfidence(result.explanation) }
              : result,
          ),
        }
      : {}),
  };
}

function normalizeExplanation(
  explanation: ResearchRun["explanations"][number],
  currentRun: boolean,
): ResearchRun["explanations"][number] {
  const currentExplanation =
    currentRun && explanation.evidencePolicyVersion === EVIDENCE_POLICY_VERSION;
  const stripEnrichmentConfidence = explanation.source === "deepwiki" || explanation.source === "hybrid";
  return {
    ...explanation,
    evidencePolicyVersion: currentExplanation
      ? explanation.evidencePolicyVersion
      : LEGACY_EVIDENCE_POLICY_VERSION,
    answers: explanation.answers.map((answer) => {
      const { confidence, ...rest } = answer;
      const omitConfidence = stripEnrichmentConfidence || answer.source === "deepwiki" || answer.source === "hybrid";
      return {
        ...rest,
        verified: false,
        ...(!omitConfidence && confidence !== undefined
          ? { confidence: currentExplanation ? confidence : Math.min(confidence, 0.5) }
          : {}),
        evidence: answer.evidence.map((anchor) =>
          currentExplanation && anchor.evidencePolicyVersion === EVIDENCE_POLICY_VERSION
            ? anchor
            : downgradeImportedAnchor(anchor),
        ),
      };
    }),
    implementationMap: {
      ...explanation.implementationMap,
      files: explanation.implementationMap.files.map((file) => ({
        ...file,
        evidence: file.evidence.map((anchor) =>
          currentExplanation && anchor.evidencePolicyVersion === EVIDENCE_POLICY_VERSION
            ? anchor
            : downgradeImportedAnchor(anchor),
        ),
      })),
    },
  };
}

function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function canPersistRun(run: ResearchRun, repoVisibility?: ReadonlyMap<string, RepoVisibilityState>): boolean {
  for (const candidate of run.candidates) {
    const flags = candidate as { private?: unknown; visibility?: unknown };
    if (flags.private === true || flags.visibility === "private" || flags.visibility === "internal") {
      return false;
    }
  }
  if (run.evidenceOrigin === "synthetic_mock") return true;
  if (!repoVisibility) {
    return run.evidenceOrigin !== "repository_observation";
  }
  const referencedRepos = new Set<string>();
  for (const candidate of run.candidates) referencedRepos.add(candidate.repo.toLowerCase());
  for (const scored of run.scoredCandidates) referencedRepos.add(scored.repo.toLowerCase());
  for (const repo of run.selectedRepos) referencedRepos.add(repo.toLowerCase());
  for (const explanation of run.explanations) referencedRepos.add(explanation.repo.toLowerCase());
  if ("observations" in run && Array.isArray(run.observations)) {
    for (const observation of run.observations) {
      if (observation.repo) referencedRepos.add(observation.repo.toLowerCase());
    }
  }
  if ("brief" in run && run.brief && Array.isArray(run.brief.seeds)) {
    for (const seed of run.brief.seeds) referencedRepos.add(seed.repo.toLowerCase());
  }
  for (const repo of referencedRepos) {
    if (repoVisibility.get(repo) !== "public") return false;
  }
  return true;
}
