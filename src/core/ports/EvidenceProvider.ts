import { Context } from "effect";
import type { CodeSearchScope } from "../../schemas/searchProbe.js";
import type {
  CandidateRepo,
  EvidenceAnchor,
  EvidenceProviderName,
  FeatureSpec,
  RepoQuestionAnswer,
  SearchProbe,
  SourceObservation,
} from "../../schemas/index.js";

export interface RepoRef {
  repo: string; // "owner/name"
  ref?: string;
}

/** Normalized search result — never raw provider output. */
export interface NormalizedSearchResult {
  repo: string;
  path: string;
  branch?: string;
  line?: number;
  probeId: string;
  snippet?: string;
  truncated?: boolean;
  visibility?: "public" | "private" | "internal";
  raw?: unknown;
}

export interface RepoSearchQuery {
  query: string;
  language?: string;
  maxResults?: number;
}

export interface RepoSearchResult {
  repo: string;
  url?: string;
  description?: string;
  stars?: number;
  archived?: boolean;
  pushedAt?: string;
  visibility?: "public" | "private" | "internal";
}

export interface RepoMetadata {
  repo: string;
  owner: string;
  name: string;
  defaultBranch?: string;
  language?: string;
  url?: string;
  archived?: boolean;
  stars?: number;
  pushedAt?: string;
  visibility?: "public" | "private" | "internal";
}

export type RevisionResolution =
  | { sha: string; ref: string; source: "provider" }
  | { unavailableReason: string };

export interface FileReadRequest {
  repo: string;
  path: string;
  ref?: string;
  startLine?: number;
  endLine?: number;
  matchString?: string;
  matchContextLines?: number;
  ranges?: Array<{ startLine: number; endLine: number }>;
  maxBytes?: number;
  view?: "raw" | "slice" | "symbols";
}

export interface FileEvidenceBase {
  provider: EvidenceProviderName;
  repo: string;
  path: string;
  ref?: string;
  /** Provider-returned immutable commit/revision, when available. */
  resolvedRevision?: string;
  startLine?: number;
  endLine?: number;
  offsetStart?: number;
  offsetSemantics?: string;
  truncationNotice?: string;
  url?: string;
  /** Set when the file could not be read; the reason becomes a missingProof entry. */
  unavailableReason?: string;
  lfsPointer?: { oid: string; size: number };
  isBinary?: boolean;
  byteLength?: number;
  symbols?: Array<{ name: string; kind: string; line: number; endLine?: number }>;
}

export type FoundFileEvidence = FileEvidenceBase & {
  readStatus?: "complete" | "partial" | "unavailable";
  errorKind?: "unavailable";
  content?: string;
};

export type NotFoundFileEvidence = FileEvidenceBase & {
  readStatus: "unavailable";
  errorKind: "not_found";
  content?: undefined;
};

export type FileEvidence = FoundFileEvidence | NotFoundFileEvidence;

export interface RepoTree {
  repo: string;
  paths: string[];
  sha?: string;
  truncated?: boolean;
  entries?: Array<{ path: string; type: "blob" | "tree"; sha?: string; size?: number }>;
}

export interface IssueProposal {
  repo: string;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  url: string;
  createdAt: string;
  updatedAt: string;
}

export interface IssueSearchQuery {
  query: string;
  repo?: string;
  maxResults: number;
}

export interface IssueReadRequest {
  repo: string;
  number: number;
}

export interface PullRequestSummary {
  repo: string;
  number: number;
  title: string;
  state: "open" | "closed";
  url: string;
  createdAt: string;
  updatedAt: string;
  mergedAt?: string;
}

export interface PullRequestFile {
  path: string;
  previousPath?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export interface PullRequestDetail extends PullRequestSummary {
  body: string;
  baseRef: string;
  headRef: string;
  baseSha: string;
  headSha: string;
  files?: PullRequestFile[];
}

export interface PullRequestQuery {
  repo?: string;
  query?: string;
  state?: "open" | "closed" | "all";
  maxResults?: number;
}

export type SearchQualifier = CodeSearchScope["qualifiers"][number]["name"];

/** Search behavior the adapter currently passes through to its provider. */
export interface ProviderSearchCapabilities {
  capabilityVersion: string;
  revisionPinning: boolean;
  supportedQualifiers: { codeSearch: SearchQualifier[]; repoSearch: SearchQualifier[] };
  codeSearch: boolean;
  repoSearch: boolean;
  issues: boolean;
  batch: { codeSearch: boolean; repoSearch: boolean; maxCodeQueriesPerCall?: number };
}

export interface LocalRepoRef {
  repo: string;
  localPath: string;
}

/**
 * Core evidence interface from docs/01_architecture.md. Core logic depends
 * on this interface only — never on GitHub or DeepWiki directly.
 */
export interface EvidenceProvider {
  readonly name: EvidenceProviderName;
  searchCapabilities(): ProviderSearchCapabilities;
  /** Results may carry per-probe receipts through the helpers in searchCodeReceipt. */
  searchCode(probes: SearchProbe[], options?: { limit?: number }): Promise<NormalizedSearchResult[]>;
  searchRepos(query: RepoSearchQuery): Promise<RepoSearchResult[]>;
  getRepoMetadata(repo: RepoRef): Promise<RepoMetadata>;
  resolveRevision?(input: RepoRef): Promise<RevisionResolution>;
  getFile(input: FileReadRequest): Promise<FileEvidence>;
  searchIssues?(input: IssueSearchQuery): Promise<IssueProposal[]>;
  getIssue?(input: IssueReadRequest): Promise<IssueProposal>;
  listPullRequests?(input: PullRequestQuery & RepoRef): Promise<PullRequestSummary[]>;
  getPullRequest?(input: { repo: string; number: number }): Promise<PullRequestDetail>;
  searchPullRequests?(input: PullRequestQuery & { query: string }): Promise<PullRequestSummary[]>;
  getRepoTree?(repo: RepoRef): Promise<RepoTree>;
  cloneRepo?(repo: RepoRef): Promise<LocalRepoRef>;
}

export const EvidenceProviderPort = Context.Reference<EvidenceProvider | null>(
  "research-orchestrator/EvidenceProvider",
  { defaultValue: () => null },
);

// ---------------------------------------------------------------------------
// Repo explainer (DeepWiki + fallback) interfaces from docs/05_deepwiki_adapter.md
// ---------------------------------------------------------------------------

export interface CapabilityResult {
  provider: string;
  available: boolean;
  indexed?: boolean;
  lastIndexedAt?: string;
  indexedCommit?: string;
  stale?: boolean;
  reason?: string;
}

export interface ExplainInput {
  repo: RepoRef;
  feature: FeatureSpec;
  questions: string[];
  signal?: AbortSignal;
  freshnessPolicy?: {
    maxAgeDays?: number;
    requireCommitCheck?: boolean;
  };
}

export type CitationEvidenceAnchor = EvidenceAnchor & { verified?: boolean; mismatchReason?: string };

export interface ExplainOutput {
  provider: "deepwiki" | "github-fallback" | "hybrid" | "mock";
  source?: "deepwiki" | "github_fallback" | "hybrid" | "mock";
  repo: string;
  verified?: boolean;
  evidencePolicyVersion?: "phase1_exact_quotation_v1" | "phase2_claim_evidence_v2" | "legacy_unvalidated";
  wikiContext?: { available: boolean; structureSummary?: string; excerpt?: string };
  evidenceStatus?: "attached" | "none";
  evidenceNote?: string;
  verificationGuidance?: string;
  answers: RepoQuestionAnswer[];
  freshness?: CapabilityResult;
  warnings: string[];
  /** Exact evidence anchors collected while verifying (hybrid/fallback flows). */
  anchors?: CitationEvidenceAnchor[];
  observations?: SourceObservation[];
}

export interface RepoExplainer {
  canExplain(repo: RepoRef): Promise<CapabilityResult>;
  explain(input: ExplainInput): Promise<ExplainOutput>;
}

/** Helper to build a CandidateRepo shell from a repo string. */
export function candidateShell(repo: string): Pick<CandidateRepo, "repo" | "owner" | "name"> {
  const [owner = "unknown", name = repo] = repo.split("/");
  return { repo, owner, name };
}

export type { EvidenceAnchor };
