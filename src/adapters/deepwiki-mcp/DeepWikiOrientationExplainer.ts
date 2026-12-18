import { Layer } from "effect";
import { ResearchError } from "../../core/errors.js";
import type { CitationEvidenceAnchor, RepoRef } from "../../core/ports/EvidenceProvider.js";
import {
  RepoExplainerPort,
  type CapabilityResult,
  type ExplainInput,
  type ExplainOutput,
  type RepoExplainer,
} from "../../core/ports/RepoExplainer.js";
import type { RepoQuestionAnswer } from "../../schemas/index.js";
import {
  DeepWikiMcpClient,
  type DeepWikiCallToolArgs,
  type DeepWikiMcpClientOptions,
  type DeepWikiRepoVisibility,
} from "./DeepWikiMcpClient.js";

export type DeepWikiRepoRef = RepoRef & { visibility?: DeepWikiRepoVisibility; private?: boolean };

export interface DeepWikiOrientationOptions extends Omit<DeepWikiMcpClientOptions, "getVisibility"> {
  getVisibility?: (repo: RepoRef) => DeepWikiRepoVisibility | Promise<DeepWikiRepoVisibility>;
  operationTimeoutMs?: number;
  now?: () => Date;
}

export type DeepWikiContext = {
  available: boolean;
  structureSummary?: string;
  excerpt?: string;
};

export type DeepWikiEvidenceStatus = "attached" | "none";

export type DeepWikiOrientationAnswer = Omit<RepoQuestionAnswer, "confidence" | "evidence"> & {
  source: "deepwiki";
  evidence: CitationEvidenceAnchor[];
  evidenceStatus: DeepWikiEvidenceStatus;
  evidenceNote: string;
  verified: false;
  retrievedAt: string;
  confidence?: never;
};

export type DeepWikiOrientationOutput = Omit<ExplainOutput, "answers" | "freshness"> & {
  provider: "deepwiki";
  source: "deepwiki";
  verified: false;
  wikiContext: DeepWikiContext;
  evidenceStatus: DeepWikiEvidenceStatus;
  evidenceNote: string;
  verificationGuidance: string;
  answers: DeepWikiOrientationAnswer[];
  freshness: CapabilityResult & { retrievedAt: string; indexedCommit: undefined };
};

const STOP_WORDS = new Set(
  "a an and are can does do for how i in is it of or the this to what when where which with you".split(" "),
);
const DEFAULT_OPERATION_TIMEOUT_MS = 75_000;
const DEFAULT_CONTEXT_STEP_TIMEOUT_MS = 8_000;
const NO_EVIDENCE_NOTE = "DeepWiki returned no structured source evidence for this answer.";
const VERIFICATION_GUIDANCE =
  "Verify DeepWiki claims against pinned GitHub source anchors using gh.searchCode, gh.getTree, and gh.getFile at a 40-character commit SHA, or run research.find with a structured brief.";
const MAX_STRUCTURE_SUMMARY_CHARS = 1200;
const FIXED_CITATION_ROLE = "deepwiki_citation";

function orientationWarning(evidenceStatus: DeepWikiEvidenceStatus): string {
  const evidenceSummary =
    evidenceStatus === "attached"
      ? "DeepWiki returned candidate citations only (unverified)."
      : "DeepWiki returned no structured source evidence.";
  return `DeepWiki orientation is DeepWiki-sourced and unverified. ${evidenceSummary} ${VERIFICATION_GUIDANCE}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function terms(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu)?.filter((word) => !STOP_WORDS.has(word)));
}

function extractToolTexts(result: unknown): string[] {
  if (!isRecord(result)) return [];
  const structured = result.structuredContent;
  if (typeof structured === "string" && structured.trim()) return [structured];
  if (isRecord(structured)) {
    for (const key of ["result", "answer", "text"] as const) {
      const candidate = structured[key];
      if (typeof candidate === "string" && candidate.trim()) return [candidate];
    }
  }
  if (!Array.isArray(result.content)) return [];
  return result.content.flatMap((item: unknown) =>
    isRecord(item) && item.type === "text" && typeof item.text === "string" && item.text.trim()
      ? [item.text]
      : [],
  );
}

function isValidRelativeRepoPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\") || /[\r\n\0#?]/.test(trimmed)) return false;
  return trimmed.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isValidRepoSlug(rawRepo: string): boolean {
  return /^[\w.-]+\/[\w.-]+$/.test(rawRepo) && !rawRepo.split("/").some((part) => part === "." || part === "..");
}

function isValidCitationRef(rawRef: string): boolean {
  if (!rawRef || rawRef.startsWith("-") || rawRef.startsWith("/") || rawRef.endsWith("/") || rawRef.endsWith(".")) {
    return false;
  }
  if (rawRef.includes("..") || rawRef.includes("//") || rawRef.includes("@{")) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(rawRef)) return false;
  return rawRef.split("/").every((segment) => segment.length > 0 && !segment.startsWith(".") && !segment.endsWith(".lock"));
}

function safeCitationUrl(
  rawUrl: unknown,
  repo: string,
  path: string,
  ref?: string,
  startLine?: number,
  endLine?: number,
): string | undefined {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return undefined;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "github.com") return undefined;
    if (parsed.username || parsed.password || parsed.port || parsed.search) return undefined;
    if (parsed.hash) {
      const hashMatch = /^#L(\d+)(?:-L(\d+))?$/.exec(parsed.hash);
      if (!hashMatch) return undefined;
      const hashStart = Number.parseInt(hashMatch[1]!, 10);
      const hashEnd = hashMatch[2] ? Number.parseInt(hashMatch[2], 10) : hashStart;
      if (!Number.isSafeInteger(hashStart) || !Number.isSafeInteger(hashEnd) || hashStart < 1 || hashEnd < hashStart) {
        return undefined;
      }
      if (startLine === undefined) return undefined;
      const expectedEnd = endLine ?? startLine;
      if (hashStart !== startLine || hashEnd !== expectedEnd) return undefined;
    }
    const segments = parsed.pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment));
    if (segments.length < 5) return undefined;
    const [owner, name, kind, ...restAfterKind] = segments;
    if (`${owner}/${name}`.toLowerCase() !== repo.toLowerCase()) return undefined;
    if (kind !== "blob" && kind !== "raw") return undefined;
    if (ref !== undefined) {
      if (restAfterKind.join("/") !== `${ref}/${path}`) return undefined;
    } else {
      const pathSegments = path.split("/");
      if (restAfterKind.length <= pathSegments.length) return undefined;
      const refSegments = restAfterKind.slice(0, restAfterKind.length - pathSegments.length);
      const trailingPath = restAfterKind.slice(restAfterKind.length - pathSegments.length);
      if (trailingPath.join("/") !== path) return undefined;
      if (!isValidCitationRef(refSegments.join("/"))) return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

function firstDefined(entry: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (Object.hasOwn(entry, key) && entry[key] !== undefined) return entry[key];
  }
  return undefined;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function extractStructuredCitations(
  result: unknown,
  defaultRepo: string,
  questionIndex: number,
): CitationEvidenceAnchor[] {
  if (!isRecord(result) || !isValidRepoSlug(defaultRepo)) return [];
  const containers: Record<string, unknown>[] = [];
  if (isRecord(result.structuredContent)) containers.push(result.structuredContent);
  containers.push(result);

  const anchors: CitationEvidenceAnchor[] = [];
  const seen = new Set<string>();
  for (const container of containers) {
    for (const key of ["citations", "evidence", "sources"] as const) {
      const list = container[key];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (!isRecord(entry)) continue;
        const rawPath = firstNonEmptyString(entry.path, entry.filePath, entry.file);
        if (!rawPath || !isValidRelativeRepoPath(rawPath)) continue;

        let repo = defaultRepo;
        if (Object.hasOwn(entry, "repo") && entry.repo !== undefined) {
          if (typeof entry.repo !== "string") continue;
          const suppliedRepo = entry.repo.trim();
          if (!isValidRepoSlug(suppliedRepo) || suppliedRepo.toLowerCase() !== defaultRepo.toLowerCase()) continue;
          repo = defaultRepo;
        }

        const rawRefValue = firstDefined(entry, "ref", "commit", "sha");
        let ref: string | undefined;
        if (rawRefValue !== undefined) {
          if (typeof rawRefValue !== "string") continue;
          const trimmedRef = rawRefValue.trim();
          if (!isValidCitationRef(trimmedRef)) continue;
          ref = trimmedRef;
        }

        const rawStart = firstDefined(entry, "startLine", "line");
        let startLine: number | undefined;
        if (rawStart !== undefined) {
          if (typeof rawStart !== "number" || !Number.isInteger(rawStart) || rawStart < 1) continue;
          startLine = rawStart;
        }

        const rawEnd = entry.endLine;
        let endLine: number | undefined;
        if (rawEnd !== undefined) {
          if (startLine === undefined || typeof rawEnd !== "number" || !Number.isInteger(rawEnd) || rawEnd < startLine) continue;
          endLine = rawEnd;
        }

        const matchText = firstNonEmptyString(entry.matchText, entry.excerpt, entry.quote, entry.snippet);
        const url = safeCitationUrl(entry.url, repo, rawPath, ref, startLine, endLine);

        const dedupKey = `${repo}|${ref ?? ""}|${rawPath}|${startLine ?? ""}|${endLine ?? ""}|${matchText ?? ""}|${url ?? ""}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);

        anchors.push({
          id: `deepwiki_citation_q${questionIndex + 1}_${anchors.length + 1}`,
          provider: "deepwiki",
          repo,
          ...(ref ? { ref } : {}),
          path: rawPath,
          ...(startLine !== undefined ? { startLine } : {}),
          ...(endLine !== undefined ? { endLine } : {}),
          ...(matchText ? { matchText } : {}),
          ...(url ? { url } : {}),
          role: FIXED_CITATION_ROLE,
          proofLevel: "candidate",
          verified: false,
        });
      }
    }
  }
  return anchors;
}

function wikiSections(blocks: string[]): Array<{ heading: string; text: string }> {
  return blocks.flatMap((block) => {
    const sections: Array<{ heading: string; text: string }> = [];
    let heading = "";
    let lines: string[] = [];
    let fence = "";
    function flush() {
      const text = lines.join("\n").trim();
      if (heading || text) sections.push({ heading, text });
      lines = [];
    }
    for (const line of block.split(/\r?\n/)) {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (marker?.[1]) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2]?.trim()) fence = "";
      }
      const title = !fence && /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
      const setext = !fence && lines.at(-1)?.trim() && /^ {0,3}(?:=+|-+)\s*$/.test(line);
      if (title || setext) {
        const nextHeading = title ? title[1]! : lines.pop()!.trim();
        flush();
        heading = nextHeading;
      } else lines.push(line);
    }
    flush();
    return sections;
  });
}

function excerptForQuestion(question: string, sections: ReturnType<typeof wikiSections>): string | undefined {
  const query = terms(question);
  let best: { score: number; text: string } | undefined;
  for (const { heading, text } of sections) {
    const headingTerms = terms(heading);
    for (const paragraph of text.split(/\n\s*\n/).filter(Boolean).concat(text ? [] : [""])) {
      const bodyTerms = terms(paragraph);
      let score = 0;
      for (const term of query) score += Number(bodyTerms.has(term)) + 2 * Number(headingTerms.has(term));
      if (score > (best?.score ?? 0)) {
        const excerpt = paragraph.length > 900 ? `${paragraph.slice(0, 899)}…` : paragraph;
        best = { score, text: [heading, excerpt].filter(Boolean).join("\n\n") };
      }
    }
  }
  return best?.text;
}

function operationTimeoutError(message = "DeepWiki MCP operation exceeded its deadline."): ResearchError {
  return new ResearchError("deepwiki_unavailable", message);
}

export class DeepWikiOrientationExplainer implements RepoExplainer {
  constructor(private readonly options: DeepWikiOrientationOptions = {}) {}

  private clientFor(repo: DeepWikiRepoRef): { client: DeepWikiMcpClient; args: DeepWikiCallToolArgs } {
    let checked: Promise<DeepWikiRepoVisibility> | undefined;
    const getVisibility = this.options.getVisibility;
    return {
      client: new DeepWikiMcpClient({
        endpoint: this.options.endpoint,
        timeoutMs: this.options.timeoutMs,
        questionTimeoutMs: this.options.questionTimeoutMs,
        getVisibility: getVisibility
          ? (repoName) => {
              checked ??= Promise.resolve(getVisibility(repoName === repo.repo ? repo : { repo: repoName }));
              return checked;
            }
          : undefined,
      }),
      args: { repoName: repo.repo, visibility: repo.visibility, private: repo.private },
    };
  }

  private async readContextBestEffort(
    client: DeepWikiMcpClient,
    tool: "read_wiki_structure" | "read_wiki_contents",
    args: DeepWikiCallToolArgs,
    warnings: string[],
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<string[]> {
    try {
      return extractToolTexts(await client.callTool(tool, args, { signal, timeoutMs }));
    } catch (error) {
      if (signal.aborted) throw operationTimeoutError();
      if (error instanceof ResearchError && error.code === "deepwiki_unavailable") {
        warnings.push(`DeepWiki ${tool} failed (${error.message}); continuing without that context.`);
        return [];
      }
      throw error;
    }
  }

  async canExplain(repo: DeepWikiRepoRef): Promise<CapabilityResult> {
    const { client, args } = this.clientFor(repo);
    try {
      const access = await client.checkPublicAccess(args);
      if (!access.allowed) {
        return { provider: "deepwiki", available: false, reason: access.reason };
      }
      return { provider: "deepwiki", available: true };
    } finally {
      await client.close();
    }
  }

  async explain(input: ExplainInput & { repo: DeepWikiRepoRef }): Promise<DeepWikiOrientationOutput> {
    const { client, args } = this.clientFor(input.repo);
    const totalTimeoutMs = this.options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
    const deadlineAt = Date.now() + Math.max(1, totalTimeoutMs);
    const deadlineSignal = AbortSignal.timeout(Math.max(1, totalTimeoutMs));
    const operationSignal = input.signal ? AbortSignal.any([input.signal, deadlineSignal]) : deadlineSignal;
    const remainingMs = () => deadlineAt - Date.now();
    try {
      const contextWarnings: string[] = [];
      const contextStepCap = this.options.timeoutMs ?? DEFAULT_CONTEXT_STEP_TIMEOUT_MS;
      const structure = remainingMs() > 0 && !operationSignal.aborted
        ? await this.readContextBestEffort(
            client,
            "read_wiki_structure",
            args,
            contextWarnings,
            operationSignal,
            Math.min(contextStepCap, Math.max(1, remainingMs())),
          )
        : [];
      const contents = remainingMs() > 0 && !operationSignal.aborted
        ? await this.readContextBestEffort(
            client,
            "read_wiki_contents",
            args,
            contextWarnings,
            operationSignal,
            Math.min(contextStepCap, Math.max(1, remainingMs())),
          )
        : [];
      if (operationSignal.aborted || remainingMs() <= 0) {
        throw operationTimeoutError();
      }

      const sections = wikiSections([...contents, ...structure]);
      const rawStructure = structure.join("\n\n").trim();
      const structureSummary = rawStructure
        ? rawStructure.length > MAX_STRUCTURE_SUMMARY_CHARS
          ? `${rawStructure.slice(0, MAX_STRUCTURE_SUMMARY_CHARS - 1)}…`
          : rawStructure
        : undefined;
      const contextExcerpt = input.questions.length > 0
        ? excerptForQuestion(input.questions.join(" "), sections)
        : undefined;
      const wikiContext: DeepWikiContext = {
        available: sections.length > 0,
        ...(structureSummary ? { structureSummary } : {}),
        ...(contextExcerpt ? { excerpt: contextExcerpt } : {}),
      };

      const retrievedAt = (this.options.now?.() ?? new Date()).toISOString();
      const stale = input.freshnessPolicy?.requireCommitCheck === true;
      const answers: DeepWikiOrientationAnswer[] = [];
      let answeredCount = 0;

      for (const [index, question] of input.questions.entries()) {
        if (operationSignal.aborted || remainingMs() <= 0) {
          throw operationTimeoutError();
        }
        const questionBudget = Math.min(
          this.options.questionTimeoutMs ?? (this.options.timeoutMs !== undefined ? this.options.timeoutMs : 60_000),
          Math.max(1, remainingMs()),
        );
        const raw = await client.askQuestion({ ...args, question }, { signal: operationSignal, timeoutMs: questionBudget });
        const answerTexts = extractToolTexts(raw);
        const answerText = answerTexts.join("\n\n").trim();
        if (answerText) answeredCount += 1;
        else contextWarnings.push(`DeepWiki returned no answer text for question ${index + 1}.`);

        const evidence = extractStructuredCitations(raw, input.repo.repo, index);
        const answerEvidenceStatus: DeepWikiEvidenceStatus = evidence.length > 0 ? "attached" : "none";
        const answerEvidenceNote =
          evidence.length > 0
            ? `DeepWiki attached ${evidence.length} unverified candidate citation(s); verify against pinned GitHub source before relying on them.`
            : NO_EVIDENCE_NOTE;

        answers.push({
          question,
          answer: answerText || "DeepWiki returned no answer text for this question.",
          source: "deepwiki",
          evidence,
          evidenceStatus: answerEvidenceStatus,
          evidenceNote: answerEvidenceNote,
          verified: false,
          retrievedAt,
        });
      }

      const allEvidence = answers.flatMap((answer) => answer.evidence);
      const evidenceStatus: DeepWikiEvidenceStatus = allEvidence.length > 0 ? "attached" : "none";
      const evidenceNote =
        allEvidence.length > 0
          ? `DeepWiki attached ${allEvidence.length} unverified candidate citation(s); verify against pinned GitHub source before relying on them.`
          : NO_EVIDENCE_NOTE;
      const warnings = [orientationWarning(evidenceStatus), ...contextWarnings];
      if (stale) warnings.push("DeepWiki supplied no indexed commit for the requested freshness check.");

      const indexed = sections.length > 0 || answeredCount > 0;
      return {
        provider: "deepwiki",
        source: "deepwiki",
        repo: input.repo.repo,
        verified: false,
        wikiContext,
        evidenceStatus,
        evidenceNote,
        verificationGuidance: VERIFICATION_GUIDANCE,
        answers,
        warnings,
        ...(allEvidence.length > 0 ? { anchors: allEvidence } : {}),
        freshness: {
          provider: "deepwiki",
          available: indexed,
          indexed,
          ...(stale ? { stale } : {}),
          indexedCommit: undefined,
          retrievedAt,
        },
      };
    } finally {
      await client.close();
    }
  }
}

export function makeDeepWikiOrientationLayer(options: DeepWikiOrientationOptions = {}) {
  return Layer.succeed(RepoExplainerPort, new DeepWikiOrientationExplainer(options));
}
