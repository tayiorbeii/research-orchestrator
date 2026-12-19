import { createHash } from "node:crypto";
import { isRepoDenialStatus, repoVisibility } from "../githubVisibility.js";
import { Layer } from "effect";
import { ResearchError } from "../../core/errors.js";
import {
  inferRepoVisibility,
  isCachedVisibilityResult,
  markCachedVisibilityResult,
  markObservedRepoVisibility,
  readObservedRepoVisibility,
  VERIFY_REPO_VISIBILITY_LIVE,
  rethrowVisibilityAbort,
  type ObservedRepoVisibility,
  type RepoVisibilityState,
} from "../../core/ports/ResearchRuntime.js";
import {
  EvidenceProviderPort,
  type EvidenceProvider,
  type FileEvidence,
  type FileEvidenceBase,
  type FileReadRequest,
  type IssueProposal,
  type IssueReadRequest,
  type IssueSearchQuery,
  type NormalizedSearchResult,
  type ProviderSearchCapabilities,
  type PullRequestQuery,
  type RepoMetadata,
  type RepoRef,
  type RepoSearchQuery,
  type RepoSearchResult,
  type RepoTree,
  type RevisionResolution,
} from "../../core/ports/EvidenceProvider.js";
import type { SearchProbe } from "../../schemas/index.js";
import { sliceFile } from "./fileSlicer.js";
import { GhApi, jsonResponse, limitResults, repositoryPath, requireSuccess, type GhGitHubEvidenceProviderConfig } from "./ghApi.js";
import { GhPullRequests } from "./pullRequests.js";
import { decodeHttpBody, isJsonContentType, type HttpFrame } from "./httpFrameParser.js";

const COMMIT_SHA = /^[a-f0-9]{40}$/i;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const TEXT_MATCH = "application/vnd.github.text-match+json";
const RAW_CONTENT = "Accept: application/vnd.github.raw+json";

interface GitHubRepo {
  full_name: string;
  owner: { login: string };
  name: string;
  default_branch?: string;
  language?: string | null;
  html_url?: string;
  description?: string | null;
  private?: boolean;
  visibility?: string;
  archived?: boolean;
  stargazers_count?: number;
  pushed_at?: string;
}

interface CodeHit {
  repository?: { full_name: string; private?: boolean; visibility?: string };
  path?: string;
  text_matches?: Array<{ property?: string; fragment?: string }>;
}

interface GitHubIssue {
  repository_url?: string;
  repository?: { private?: boolean };
  number: number;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  html_url: string;
  created_at: string;
  updated_at: string;
  pull_request?: unknown;
}

type TreeEntry = NonNullable<RepoTree["entries"]>[number];
interface GitHubTree {
  truncated?: boolean;
  tree?: Array<Omit<TreeEntry, "type"> & { type: string; mode?: string }>;
}

interface GitHubContent {
  type?: string;
  encoding?: string;
  content?: string;
  sha?: string;
  size?: number;
  target?: string | null;
  submodule_git_url?: string | null;
}

export class GhGitHubEvidenceProvider implements EvidenceProvider {
  readonly name = "github" as const;
  private readonly api: GhApi;
  private readonly pullRequests: GhPullRequests;
  private readonly maxTreeRequests: number;
  private readonly mutableRefTtlMs: number;
  private readonly metadataTtlMs: number;
  private readonly runSignal?: AbortSignal;
  private readonly metadata = new Map<string, TimedMemo<RepoMetadata>>();
  private readonly revisions = new Map<string, TimedMemo<RevisionResolution>>();

  constructor(config: GhGitHubEvidenceProviderConfig = {}) {
    this.api = new GhApi(config);
    this.runSignal = config.quotaWait?.signal;
    this.pullRequests = new GhPullRequests(this.api);
    const budget = config.maxTreeRequests ?? 25;
    if (!Number.isSafeInteger(budget) || budget < 1) throw new Error("maxTreeRequests must be a positive integer.");
    this.maxTreeRequests = budget;
    this.mutableRefTtlMs = config.mutableRefTtlMs ?? 60_000;
    this.metadataTtlMs = config.metadataTtlMs ?? this.mutableRefTtlMs;
  }

  get quotaCoordinator() {
    return this.api.quotaCoordinator;
  }

  checkAuth(): Promise<void> {
    return this.api.checkAuth();
  }

  searchCapabilities(): ProviderSearchCapabilities {
    return {
      capabilityVersion: "github-gh-search-query-v1",
      revisionPinning: true,
      supportedQualifiers: {
        codeSearch: ["language", "path", "filename", "extension", "repo", "org"],
        repoSearch: ["language", "org"],
      },
      codeSearch: true, repoSearch: true, issues: true,
      batch: { codeSearch: false, repoSearch: false },
    };
  }

  async searchCode(probes: SearchProbe[], options?: { limit?: number }): Promise<NormalizedSearchResult[]> {
    const results: NormalizedSearchResult[] = [];
    for (const probe of probes) {
      if (probe.kind === "repo_search") continue;
      const hits = await this.api.search<CodeHit, Omit<NormalizedSearchResult, "probeId">>(
        "search/code", probe.query.trim(), limitResults(options?.limit, 30), {
          resource: "code_search",
          accept: TEXT_MATCH,
          isPublic: (item) => isPublicRepo(item.repository),
          normalize: (data) => (data.items ?? []).flatMap((item) => {
            if (!item.repository?.full_name || !item.path) return [];
            const fragments = new Set(item.text_matches?.flatMap(({ fragment, property }) =>
              fragment && (property === undefined || property === "content") ? [fragment] : [],
            ));
            const visibility = repoVisibility(item.repository);
            return [{
              repo: item.repository.full_name,
              path: item.path,
              snippet: fragments.size > 0 ? [...fragments].join("\n…\n") : undefined,
              truncated: data.incomplete_results === true || (data.total_count ?? 0) > (data.items?.length ?? 0),
              ...(visibility ? { visibility } : {}),
            }];
          }),
        },
      );
      for (const hit of hits) {
        const row = { ...hit, probeId: probe.id };
        results.push(isCachedVisibilityResult(hit) ? markCachedVisibilityResult(row) : row);
      }
    }
    return results;
  }

  async searchRepos(input: RepoSearchQuery): Promise<RepoSearchResult[]> {
    const count = limitResults(input.maxResults, 10, 100);
    if (count === 0) return [];
    const query = [input.query.trim(), input.language ? `language:${quoteQualifier(input.language)}` : ""].filter(Boolean).join(" ");
    return this.api.search<GitHubRepo, RepoSearchResult>("search/repositories", query, count, {
      isPublic: isPublicRepo,
      normalize: ({ items }) => (items ?? []).slice(0, count).map((item) => {
        const visibility = repoVisibility(item);
        return {
          repo: item.full_name, url: item.html_url, description: item.description ?? undefined,
          stars: item.stargazers_count, archived: item.archived, pushedAt: item.pushed_at,
          ...(visibility ? { visibility } : {}),
        };
      }),
    });
  }

  async getRepoMetadata(input: RepoRef): Promise<RepoMetadata> {
    return memoizeWithTtl(this.metadata, input.repo.toLowerCase(), this.metadataTtlMs, () => this.api.nowMs(), async () => {
      const data = jsonResponse<GitHubRepo>(await this.requestRepo(input.repo));
      if (!data.full_name || !data.owner?.login || !data.name) {
        throw new ResearchError("incomplete_results", "GitHub returned incomplete repository metadata.");
      }
      const language = typeof data.language === "string" && data.language.trim() ? data.language.trim() : undefined;
      const visibility = repoVisibility(data);
      return {
        repo: data.full_name, owner: data.owner.login, name: data.name, defaultBranch: data.default_branch,
        url: data.html_url, archived: data.archived, stars: data.stargazers_count, pushedAt: data.pushed_at,
        ...(language ? { language } : {}),
        ...(visibility ? { visibility } : {}),
      };
    }, () => true, markCachedVisibilityResult);
  }

  private async requestRepo(repo: string): Promise<HttpFrame> {
    const frame = await this.api.request(repositoryPath(repo));
    // GhApi throws for rate limited responses before returning a frame.
    if (isRepoDenialStatus(frame.status)) {
      try {
        requireSuccess(frame);
      } catch (error) {
        if (error instanceof ResearchError) markObservedRepoVisibility(error, { repo, visibility: "unknown", inaccessible: true });
        throw error;
      }
    }
    return frame;
  }

  async [VERIFY_REPO_VISIBILITY_LIVE](repo: string): Promise<ObservedRepoVisibility> {
    let canonicalRepo: string | undefined;
    try {
      const frame = await this.requestRepo(repo);
      this.runSignal?.throwIfAborted();
      if (frame.status !== 200) {
        this.clearRepoMemos(repo);
        return { repo, visibility: "unknown" };
      }
      const data = jsonResponse<GitHubRepo>(frame);
      canonicalRepo = typeof data.full_name === "string" ? data.full_name : undefined;
      const visibility: RepoVisibilityState = data.private === true || data.visibility === "private"
        ? "private"
        : data.visibility === "internal"
          ? "internal"
          : repoVisibility(data) ?? (data.visibility === "public" ? "public" : "unknown");
      if (visibility !== "public") {
        this.clearRepoMemos(repo, canonicalRepo);
      }
      return {
        repo,
        ...(canonicalRepo ? { canonicalRepo } : {}),
        visibility,
      };
    } catch (error) {
      rethrowVisibilityAbort(error, this.runSignal);
      this.clearRepoMemos(repo, canonicalRepo);
      return readObservedRepoVisibility(error) ?? {
        repo,
        ...(canonicalRepo ? { canonicalRepo } : {}),
        visibility: "unknown",
      };
    }
  }

  async resolveRevision(input: RepoRef): Promise<RevisionResolution> {
    const endpoint = repositoryPath(input.repo);
    let ref = input.ref;
    if (!ref || ref === "HEAD") ref = (await this.getRepoMetadata(input)).defaultBranch ?? "HEAD";
    if (ref === "." || ref === "..") return { unavailableReason: "The GitHub revision is invalid." };
    if (COMMIT_SHA.test(ref)) return { sha: ref.toLowerCase(), ref, source: "provider" };
    const requestedRef = ref;
    return memoizeWithTtl(this.revisions, `${input.repo.toLowerCase()}:${requestedRef}`, this.mutableRefTtlMs, () => this.api.nowMs(), async () => {
      const frame = await this.api.request(`${endpoint}/commits/${encodeURIComponent(requestedRef)}`, ["-H", "Accept: application/vnd.github.sha"]);
      requireSuccess(frame);
      const sha = frame.body.toString("utf8").trim();
      if (!COMMIT_SHA.test(sha)) return { unavailableReason: "GitHub did not return a 40-character commit SHA." };
      return { sha: sha.toLowerCase(), ref: requestedRef, source: "provider" };
    }, (result) => "sha" in result);
  }

  async getRepoTree(input: RepoRef): Promise<RepoTree> {
    const revision = await this.resolveRevision(input);
    if (!("sha" in revision)) throw new ResearchError("incomplete_results", revision.unavailableReason);
    const endpoint = `${repositoryPath(input.repo)}/git/trees`;
    const initial = await this.api.json<GitHubTree>(`${endpoint}/${revision.sha}?recursive=1`);
    if (!Array.isArray(initial.tree)) throw new ResearchError("incomplete_results", "GitHub did not return a repository tree.");
    const entries = new Map<string, TreeEntry>();
    const add = (entry: NonNullable<GitHubTree["tree"]>[number], prefix: string) => {
      if (entry.type !== "blob" && entry.type !== "tree") return;
      const path = prefix + entry.path;
      entries.set(path, { path, type: entry.type, sha: entry.sha, size: entry.size });
    };
    for (const entry of initial.tree) add(entry, "");

    let truncated = false;
    if (initial.truncated) {
      const pending = [{ sha: revision.sha, prefix: "" }];
      let index = 0;
      for (; index < pending.length && index + 1 < this.maxTreeRequests; index += 1) {
        const { sha, prefix } = pending[index]!;
        const page = await this.api.json<GitHubTree>(`${endpoint}/${sha}`);
        truncated ||= page.truncated === true || !Array.isArray(page.tree);
        for (const entry of page.tree ?? []) {
          add(entry, prefix);
          if (entry.type === "tree") {
            if (entry.sha && COMMIT_SHA.test(entry.sha)) pending.push({ sha: entry.sha, prefix: `${prefix}${entry.path}/` });
            else truncated = true;
          }
        }
      }
      truncated ||= index < pending.length;
    }
    const allEntries = [...entries.values()];
    return { repo: input.repo, sha: revision.sha, paths: allEntries.filter(({ type }) => type === "blob").map(({ path }) => path), entries: allEntries, truncated };
  }

  async getFile(input: FileReadRequest): Promise<FileEvidence> {
    const base: FileEvidenceBase = { provider: this.name, repo: input.repo, path: input.path, ref: input.ref };
    const unavailable = (unavailableReason: string, byteLength?: number, extra?: Partial<FileEvidenceBase>): FileEvidence => ({
      ...base, ...extra, readStatus: "unavailable", unavailableReason, byteLength,
    });
    const pathParts = input.path.split("/");
    if (pathParts.some((part) => !part || part === "." || part === "..")) {
      return unavailable("The requested path must identify a repository file.");
    }
    const revision = await this.resolveRevision(input);
    if (!("sha" in revision)) return unavailable(revision.unavailableReason);
    const root = repositoryPath(input.repo);
    const path = pathParts.map(encodeURIComponent).join("/");
    const endpoint = `${root}/contents/${path}?ref=${revision.sha}`;
    const url = `https://${this.api.hostname}/${input.repo}/blob/${revision.sha}/${path}`;

    const frame = await this.api.request(endpoint, ["-H", "Accept: application/vnd.github.object+json"]);
    if (reportsOversizedFile(frame)) {
      return unavailable("The file exceeds GitHub's 100 MiB file read limit.");
    }
    if (frame.status === 404) {
      const check = await this.verifyPublicMissingFile(root, input.repo, revision.sha, input.ref);
      if (check.confirmed) {
        return markObservedRepoVisibility(
          {
            ...base,
            readStatus: "unavailable" as const,
            errorKind: "not_found" as const,
            unavailableReason: `File not found in public repository (HTTP 404): ${input.path}.`,
          },
          {
            repo: input.repo,
            canonicalRepo: check.canonicalRepo,
            visibility: "public",
          },
        );
      }
      try {
        requireSuccess(frame);
      } catch (error) {
        if (error instanceof ResearchError) {
          const { confirmed: _confirmed, ...observed } = check;
          throw markObservedRepoVisibility(error, observed);
        }
        throw error;
      }
    }
    const data = jsonResponse<GitHubContent>(frame);
    if (data.size !== undefined && data.size > MAX_FILE_BYTES) {
      return unavailable("The file exceeds GitHub's 100 MiB file read limit.", data.size);
    }
    if (Array.isArray(data) || data.submodule_git_url || data.target || data.type !== undefined && data.type !== "file"
        || !(data.content !== undefined || data.sha)) {
      return unavailable("GitHub did not return readable file metadata.");
    }
    let bytes = base64Content(data);
    if (!bytes || data.size !== undefined && bytes.length !== data.size) {
      bytes = await this.readRawFile(endpoint, root, data);
    }
    if (!bytes) return unavailable("GitHub did not return the full file content.", data.size);
    if (bytes.length > MAX_FILE_BYTES) {
      return unavailable("The file exceeds GitHub's 100 MiB file read limit.", bytes.length);
    }
    // GitHub Contents API dereferences symlinks to target bytes while keeping the
    // symlink's path and type:"file"; require a matching committed git blob SHA
    // before binding resolvedRevision or returning file content.
    if (typeof data.sha !== "string" || !COMMIT_SHA.test(data.sha) || gitBlobSha(bytes) !== data.sha.toLowerCase()) {
      return unavailable(
        "GitHub returned file content without a matching committed git blob SHA (for example, a dereferenced symlink).",
      );
    }
    return { ...base, resolvedRevision: revision.sha, url, ...sliceFile(bytes, input) };
  }

  private clearRepoMemos(requestedRepo: string, canonical?: string): void {
    const targets = new Set<string>([requestedRepo.toLowerCase()]);
    if (canonical) targets.add(canonical.toLowerCase());
    for (const key of targets) {
      this.metadata.delete(key);
      const prefix = `${key}:`;
      for (const revKey of this.revisions.keys()) {
        if (revKey.startsWith(prefix)) this.revisions.delete(revKey);
      }
    }
  }

  private async verifyPublicMissingFile(
    rootEndpoint: string,
    requestedRepo: string,
    sha: string,
    inputRef: string | undefined,
  ): Promise<{ confirmed: true; canonicalRepo: string } | ({ confirmed: false } & ObservedRepoVisibility)> {
    let canonicalRepo: string | undefined;
    let defaultBranch: string | undefined;
    let visibility: RepoVisibilityState = "unknown";
    try {
      const frame = await this.requestRepo(requestedRepo);
      if (frame.status !== 200) {
        this.clearRepoMemos(requestedRepo);
        return { confirmed: false, repo: requestedRepo, visibility: "unknown" };
      }
      const meta = jsonResponse<GitHubRepo>(frame);
      canonicalRepo = typeof meta.full_name === "string" ? meta.full_name : undefined;
      defaultBranch = typeof meta.default_branch === "string" ? meta.default_branch : undefined;
      visibility = repoVisibility(meta) ?? inferRepoVisibility(meta);
      if (visibility !== "public") {
        this.clearRepoMemos(requestedRepo, canonicalRepo);
        return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility };
      }
      if (!canonicalRepo || canonicalRepo.toLowerCase() !== requestedRepo.toLowerCase()) {
        this.clearRepoMemos(requestedRepo, canonicalRepo);
        return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility: "unknown" };
      }
    } catch (error) {
      this.clearRepoMemos(requestedRepo, canonicalRepo);
      if (error instanceof ResearchError && (error.code === "rate_limited" || error.code === "provider_not_configured")) {
        throw markObservedRepoVisibility(error, { repo: requestedRepo, canonicalRepo, visibility: "unknown" });
      }
      return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility: "unknown", ...readObservedRepoVisibility(error) };
    }

    const refToVerify = inputRef && inputRef !== "HEAD"
      ? (COMMIT_SHA.test(inputRef) ? sha : inputRef)
      : defaultBranch;
    if (!refToVerify || refToVerify === "." || refToVerify === "..") {
      this.clearRepoMemos(requestedRepo, canonicalRepo);
      return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility: "unknown" };
    }

    try {
      const commitFrame = await this.api.request(
        `${rootEndpoint}/commits/${encodeURIComponent(refToVerify)}`,
        ["-H", "Accept: application/vnd.github.sha"],
      );
      if (commitFrame.status !== 200) {
        this.clearRepoMemos(requestedRepo, canonicalRepo);
        return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility: "unknown" };
      }
      const resolvedSha = commitFrame.body.toString("utf8").trim().toLowerCase();
      if (!COMMIT_SHA.test(resolvedSha) || resolvedSha !== sha.toLowerCase()) {
        this.clearRepoMemos(requestedRepo, canonicalRepo);
        return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility: "unknown" };
      }
      return { confirmed: true, canonicalRepo };
    } catch (error) {
      this.clearRepoMemos(requestedRepo, canonicalRepo);
      if (error instanceof ResearchError && (error.code === "rate_limited" || error.code === "provider_not_configured")) {
        throw markObservedRepoVisibility(error, { repo: requestedRepo, canonicalRepo, visibility: "unknown" });
      }
      return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility: "unknown" };
    }
  }

  private async readRawFile(endpoint: string, root: string, metadata: GitHubContent): Promise<Buffer | undefined> {
    const blobSha = metadata.sha;
    const hasBlobFallback = blobSha !== undefined && COMMIT_SHA.test(blobSha);
    let frame: HttpFrame | undefined;
    try {
      frame = await this.api.request(endpoint, ["-H", RAW_CONTENT]);
      requireSuccess(frame);
      if (metadata.size === undefined || metadata.size === frame.body.length) return frame.body;
    } catch (error) {
      if (!(error instanceof ResearchError) || !hasBlobFallback || error.code === "rate_limited"
          || error.code === "provider_not_configured" || error.code === "access_denied" || frame?.status === 401) {
        throw error;
      }
    }

    if (!hasBlobFallback) return undefined;
    const blob = await this.api.request(`${root}/git/blobs/${blobSha}`, ["-H", RAW_CONTENT]);
    requireSuccess(blob);
    if (metadata.size === blob.body.length) return blob.body;
    const bytes = decodeBlob(blob, blobSha);
    return bytes && (metadata.size === undefined || bytes.length === metadata.size) ? bytes : undefined;
  }

  async searchIssues(input: IssueSearchQuery): Promise<IssueProposal[]> {
    const count = limitResults(input.maxResults, 30, 100);
    if (input.repo !== undefined) repositoryPath(input.repo);
    if (count === 0) return [];
    const query = [input.query.trim(), input.repo !== undefined ? `repo:${input.repo}` : "", "is:issue"].filter(Boolean).join(" ");
    return this.api.search<GitHubIssue, IssueProposal>("search/issues", query, count, {
      isPublic: (item) => item.repository?.private === false,
      normalize: ({ items }) => (items ?? []).filter((issue) => !issue.pull_request).slice(0, count).map((issue) => normalizeIssue(issue, input.repo)),
    });
  }

  async getIssue(input: IssueReadRequest): Promise<IssueProposal> {
    const data = await this.api.json<GitHubIssue>(`${repositoryPath(input.repo)}/issues/${issueNumber(input.number)}`);
    if (data.pull_request) throw new ResearchError("access_denied", "The requested entry is a pull request.");
    return normalizeIssue(data, input.repo);
  }

  getPullRequest(input: { repo: string; number: number }) {
    return this.pullRequests.get(input.repo, issueNumber(input.number));
  }

  listPullRequests(input: PullRequestQuery & RepoRef) {
    return this.pullRequests.list(input);
  }

  searchPullRequests(input: PullRequestQuery & { query: string }) {
    return this.pullRequests.search(input);
  }
}

export function makeGhEvidenceProviderLayer(config: GhGitHubEvidenceProviderConfig = {}) {
  return Layer.succeed(EvidenceProviderPort, new GhGitHubEvidenceProvider(config));
}

function normalizeIssue(data: GitHubIssue, repo?: string): IssueProposal {
  return {
    repo: repo ?? /\/repos\/([^/]+\/[^/]+)$/.exec(data.repository_url ?? "")?.[1] ?? "",
    number: data.number, title: data.title, body: data.body ?? "", state: data.state, url: data.html_url,
    createdAt: data.created_at, updatedAt: data.updated_at,
  };
}

function issueNumber(number: number): number {
  if (!Number.isSafeInteger(number) || number < 1) throw new ResearchError("access_denied", "Invalid GitHub issue or pull request number.");
  return number;
}

function quoteQualifier(value: string): string {
  const trimmed = value.trim();
  return /[\s"\\]/.test(trimmed) ? JSON.stringify(trimmed) : trimmed;
}

function gitBlobSha(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function base64Content(data: GitHubContent): Buffer | undefined {
  if (data.encoding !== "base64" || typeof data.content !== "string") return undefined;
  return Buffer.from(data.content, "base64");
}

function decodeBlob(frame: HttpFrame, sha: string): Buffer {
  if (isJsonContentType(frame.headers["content-type"])) {
    try {
      const data = decodeHttpBody(frame) as GitHubContent | undefined;
      const bytes = data?.sha === sha ? base64Content(data) : undefined;
      if (bytes) return bytes;
    } catch {
      // A raw blob with a JSON content type may contain arbitrary source bytes.
    }
  }
  return frame.body;
}

function isPublicRepo(repo?: { private?: boolean; visibility?: string }): boolean {
  return repoVisibility(repo) === "public";
}

function reportsOversizedFile(frame: HttpFrame): boolean {
  if (frame.status === 413) return true;
  if (frame.status !== 403 && frame.status !== 422) return false;
  try {
    const data = decodeHttpBody(frame) as { message?: string; errors?: Array<{ code?: string }> } | undefined;
    return data?.errors?.some(({ code }) => code === "too_large") === true
      || /(?:100\s*Mi?B|100\s*megabytes)/i.test(data?.message ?? "");
  } catch {
    return false;
  }
}

interface TimedMemo<T> {
  readonly promise: Promise<T>;
  expiresAt: number;
}

function memoizeWithTtl<T>(
  cache: Map<string, TimedMemo<T>>,
  key: string,
  ttlMs: number,
  nowMs: () => number,
  fetch: () => Promise<T>,
  usable = (_result: T) => true,
  onHit?: (result: T) => T,
): Promise<T> {
  const now = nowMs();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) {
    return onHit ? cached.promise.then(onHit) : cached.promise;
  }
  cache.delete(key);
  const entry: TimedMemo<T> = {
    expiresAt: now + ttlMs,
    promise: fetch().then((result) => {
      if (!usable(result)) {
        if (cache.get(key) === entry) cache.delete(key);
      } else {
        entry.expiresAt = nowMs() + ttlMs;
      }
      return result;
    }, (error: unknown) => {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    }),
  };
  if (ttlMs > 0) cache.set(key, entry);
  return entry.promise;
}
