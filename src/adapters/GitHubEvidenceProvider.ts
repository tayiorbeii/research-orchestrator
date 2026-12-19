import { createHash } from "node:crypto";
import { Effect } from "effect";
import { GITHUB_PRIMARY_LIMIT_MESSAGE, isRepoDenialStatus, repoVisibility } from "./githubVisibility.js";
import { repositoryPath } from "./github-gh/ghApi.js";
import { sliceFile } from "./github-gh/fileSlicer.js";
import { reserveWithWait, type QuotaWaitOptions } from "./quotaWait.js";
import { isFullCommitSha } from "../core/citations/verifyCitations.js";
import type { QuotaCoordinator, QuotaResource, RateLimitHeaderUpdate } from "../core/ports/QuotaCoordinator.js";
import type {
  EvidenceProvider,
  FileEvidence,
  FileEvidenceBase,
  FileReadRequest,
  NormalizedSearchResult,
  PullRequestDetail,
  RepoMetadata,
  RepoRef,
  RepoSearchQuery,
  RepoSearchResult,
  RepoTree,
  ProviderSearchCapabilities,
  IssueProposal,
  IssueReadRequest,
  IssueSearchQuery,
  RevisionResolution,
} from "./EvidenceProvider.js";
import type { SearchProbe } from "../schemas/index.js";
import { providerNotConfigured, ResearchError } from "../core/errors.js";
import {
  inferRepoVisibility,
  markObservedRepoVisibility,
  readObservedRepoVisibility,
  VERIFY_REPO_VISIBILITY_LIVE,
  rethrowVisibilityAbort,
  type ObservedRepoVisibility,
  type RepoVisibilityState,
} from "../core/ports/ResearchRuntime.js";

export interface GitHubEvidenceProviderConfig {
  /** Personal access token; use a low-scope token (docs/09_security_privacy.md). */
  token?: string;
  baseUrl?: string;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
  /** Optional credential lookup for callers that supply their own credential store. */
  getGhToken?: () => string | undefined;
  quota?: QuotaCoordinator;
  quotaWait?: QuotaWaitOptions;
  secondaryCooldownMs?: number;
  now?: () => Date;
}

export function githubRestTokenFromEnv(env = process.env): string | undefined {
  return env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || undefined;
}

const DEFAULT_SECONDARY_COOLDOWN_MS = 60_000;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_PR_FILES = 3_000;
const PR_FILES_PAGE_SIZE = 100;
const OBJECT_CONTENT_ACCEPT = "application/vnd.github.object+json";
const RAW_CONTENT_ACCEPT = "application/vnd.github.raw+json";
const HTTP_STATUS = Symbol("httpStatus");
const SECONDARY_RATE_LIMIT_RE = /secondary rate limit|abuse detection|temporarily throttled|too many requests/i;

const NOT_CONFIGURED_HINT =
  "Run `gh auth login` or set GITHUB_TOKEN/GH_TOKEN, then retry; alternatively pass { token } or use --mock.";

/**
 * Direct GitHub REST provider with native commit-SHA pinning, repository tree
 * listing, and pull request diff reads. Not-configured calls throw structured
 * errors instead of guessing.
 */
export class GitHubEvidenceProvider implements EvidenceProvider {
  readonly name = "github" as const;
  searchCapabilities(): ProviderSearchCapabilities {
    return {
      capabilityVersion: "github-rest-search-query-v1",
      revisionPinning: true,
      supportedQualifiers: { codeSearch: ["language", "path", "filename", "extension", "repo", "org"], repoSearch: ["language", "org"] },
      codeSearch: true,
      repoSearch: true,
      issues: true,
      batch: { codeSearch: false, repoSearch: false },
    };
  }
  private readonly token: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly hasInjectedFetch: boolean;
  private readonly quota: QuotaCoordinator | undefined;
  private readonly quotaWait?: QuotaWaitOptions;
  private readonly secondaryCooldownMs: number;
  private readonly now: () => Date;

  constructor(config: GitHubEvidenceProviderConfig = {}) {
    this.token =
      config.token?.trim() ||
      githubRestTokenFromEnv() ||
      config.getGhToken?.();
    this.baseUrl = config.baseUrl ?? "https://api.github.com";
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.hasInjectedFetch = config.fetchImpl !== undefined;
    this.quota = config.quota;
    this.quotaWait = config.quotaWait;
    this.secondaryCooldownMs = config.secondaryCooldownMs ?? DEFAULT_SECONDARY_COOLDOWN_MS;
    this.now = config.now ?? (() => new Date());
  }

  get quotaCoordinator(): QuotaCoordinator | undefined {
    return this.quota;
  }

  get configured(): boolean {
    return Boolean(this.token) || this.hasInjectedFetch;
  }

  /** Check the same credential used by live requests. Never return account data. */
  async checkAuth(): Promise<void> {
    await this.request("/user", { signal: AbortSignal.timeout(5_000), resource: "core" });
  }

  private assertConfigured(): void {
    if (!this.configured) throw providerNotConfigured("GitHub", NOT_CONFIGURED_HINT);
  }

  private async sendRaw(
    path: string,
    options: { accept?: string; signal?: AbortSignal; resource?: QuotaResource; allowOversized?: boolean } = {},
  ): Promise<RawResponse> {
    this.assertConfigured();
    const safePath = path.split("?")[0]!;
    const resource = options.resource ?? "core";
    const runSignal = this.quotaWait?.signal;
    const signal = options.signal && runSignal ? AbortSignal.any([options.signal, runSignal]) : options.signal ?? runSignal;
    signal?.throwIfAborted();
    const reservation = this.quota
      ? await reserveWithWait(this.quota, resource, 1, { ...this.quotaWait, signal }, ({ cooldownUntil }) => {
        const retryAfterMs = cooldownUntil === undefined ? undefined : Math.max(0, cooldownUntil - this.now().getTime());
        return new ResearchError("rate_limited", `GitHub quota unavailable for ${safePath}.`, {
          recoverable: true,
          suggestedAction: retryAfterMs !== undefined
            ? `Retry after ${retryAfterMs} ms or wait for the rate-limit window.`
            : "Wait for the rate-limit window or use a token with more quota.",
        });
      })
      : undefined;
    if (signal?.aborted) {
      if (reservation) await Effect.runPromise(reservation.release());
      signal.throwIfAborted();
    }
    const requestTimeout = options.signal ?? AbortSignal.timeout(30_000);
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      signal: runSignal ? AbortSignal.any([runSignal, requestTimeout]) : requestTimeout,
      headers: {
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        Accept: options.accept ?? "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    const baseUpdate = parseRateLimitHeaders(response.headers, resource, this.now().getTime());
    if (!response.ok) {
      const bodyBuffer = await readResponseBuffer(response);
      const errorText = bodyBuffer.toString("utf8");
      const message = extractGitHubMessage(errorText);
      const hasSecondaryBody = SECONDARY_RATE_LIMIT_RE.test(message);
      const isSecondary = response.status === 429
        || (response.status >= 400 && response.headers.get("retry-after") !== null)
        || (response.status === 403 && hasSecondaryBody);
      const update: RateLimitHeaderUpdate = isSecondary
        ? {
            ...baseUpdate,
            secondary: true,
            retryAfterMs: baseUpdate.retryAfterMs !== undefined && baseUpdate.retryAfterMs > 0
              ? baseUpdate.retryAfterMs
              : this.secondaryCooldownMs,
          }
        : baseUpdate;
      await this.recordRateLimit(update);
      if (isSecondary || (response.status === 403 && (update.remaining === 0 || GITHUB_PRIMARY_LIMIT_MESSAGE.test(message)))) {
        throw withHttpStatus(
          new ResearchError("rate_limited", `GitHub rate limited (${response.status}) for ${safePath}.`, {
            recoverable: true,
            suggestedAction: update.retryAfterMs !== undefined
              ? `Wait ${update.retryAfterMs} ms for the rate-limit cooldown.`
              : "Wait for the rate-limit window or use a token with more quota.",
          }),
          response.status,
        );
      }
      if (response.status === 401 || response.status === 404) {
        throw withHttpStatus(
          new ResearchError("access_denied", `GitHub denied access (${response.status}) for ${safePath}.`, {
            recoverable: false,
            suggestedAction: "Check the requested repository and the caller's existing access; the provider will not retry or change credentials.",
          }),
          response.status,
        );
      }
      if (options.allowOversized && reportsOversizedError(response.status, errorText)) {
        return { status: response.status, headers: response.headers, body: bodyBuffer, oversized: true };
      }
      if (response.status === 403) {
        throw withHttpStatus(
          new ResearchError("access_denied", `GitHub denied access (${response.status}) for ${safePath}.`, {
            recoverable: false,
            suggestedAction: "Check the requested repository and the caller's existing access; the provider will not retry or change credentials.",
          }),
          response.status,
        );
      }
      throw withHttpStatus(
        new ResearchError("incomplete_results", `GitHub request failed (${response.status}) for ${safePath}.`, {
          recoverable: true,
        }),
        response.status,
      );
    }
    await this.recordRateLimit(baseUpdate);
    const body = await readResponseBuffer(response);
    return { status: response.status, headers: response.headers, body, oversized: false };
  }

  private async requestWithHeaders<T>(
    path: string,
    options: { accept?: string; signal?: AbortSignal; resource?: QuotaResource } = {},
  ): Promise<{ data: T; headers: Headers }> {
    const raw = await this.sendRaw(path, options);
    const text = raw.body.toString("utf8");
    const data = options.accept === "application/vnd.github.sha"
      ? (text as T)
      : (JSON.parse(text) as T);
    return { data, headers: raw.headers };
  }

  private async request<T>(
    path: string,
    options: { accept?: string; signal?: AbortSignal; resource?: QuotaResource } = {},
  ): Promise<T> {
    return (await this.requestWithHeaders<T>(path, options)).data;
  }

  private async recordRateLimit(update: RateLimitHeaderUpdate): Promise<void> {
    if (!this.quota) return;
    if (
      update.secondary === true || update.limit !== undefined || update.remaining !== undefined ||
      update.resetsAt !== undefined || update.retryAfterMs !== undefined
    ) {
      await Effect.runPromise(this.quota.updateFromHeaders(update));
    }
  }

  async searchCode(probes: SearchProbe[], options?: { limit?: number }): Promise<NormalizedSearchResult[]> {
    this.assertConfigured();
    const results: NormalizedSearchResult[] = [];
    for (const probe of probes) {
      if (probe.kind === "repo_search") continue;
      const q = encodeURIComponent(toGitHubQuery(probe.query));
      const data = await this.request<{
        total_count?: number;
        items?: Array<{
          repository?: { full_name?: string; private?: boolean; visibility?: string };
          path?: string;
          text_matches?: Array<{ property?: string; fragment?: string }>;
        }>;
        incomplete_results?: boolean;
      }>(`/search/code?q=${q}&per_page=${Math.min(options?.limit ?? 10, 100)}`, {
        accept: "application/vnd.github.text-match+json",
        resource: "code_search",
      });
      const truncated = data.incomplete_results === true || (data.total_count ?? 0) > (data.items?.length ?? 0);
      for (const item of data.items ?? []) {
        if (!item.repository?.full_name || !item.path) continue;
        const fragments = new Set(
          item.text_matches?.flatMap(({ fragment, property }) =>
            fragment && (property === undefined || property === "content") ? [fragment] : [],
          ),
        );
        const visibility = repoVisibility(item.repository);
        results.push({
          repo: item.repository.full_name,
          path: item.path,
          probeId: probe.id,
          ...(fragments.size > 0 ? { snippet: [...fragments].join("\n…\n") } : {}),
          truncated,
          ...(visibility ? { visibility } : {}),
        });
      }
    }
    return results;
  }

  async searchRepos(query: RepoSearchQuery): Promise<RepoSearchResult[]> {
    const trimmedQuery = query.query.trim();
    const trimmedLanguage = query.language?.trim();
    const q = trimmedLanguage && !/(?:^|\s)language:/i.test(trimmedQuery)
      ? `${trimmedQuery} language:${quoteQualifier(trimmedLanguage)}`.trim()
      : trimmedQuery;
    const data = await this.request<{
      items?: Array<{
        full_name: string;
        html_url: string;
        description?: string;
        stargazers_count?: number;
        archived?: boolean;
        pushed_at?: string;
        private?: boolean;
        visibility?: string;
      }>;
    }>(`/search/repositories?q=${encodeURIComponent(q)}&per_page=${query.maxResults ?? 10}`, { resource: "search" });
    return (data.items ?? []).map((item) => {
      const visibility = repoVisibility(item);
      return {
        repo: item.full_name, url: item.html_url, description: item.description,
        stars: item.stargazers_count, archived: item.archived, pushedAt: item.pushed_at,
        ...(visibility ? { visibility } : {}),
      };
    });
  }

  async searchIssues(input: IssueSearchQuery): Promise<IssueProposal[]> {
    if (input.repo !== undefined) repositoryPath(input.repo);
    const query = [input.query, input.repo !== undefined ? `repo:${input.repo}` : undefined].filter(Boolean).join(" ");
    const data = await this.request<{ items?: Array<GitHubIssue & { pull_request?: unknown }> }>(
      `/search/issues?q=${encodeURIComponent(query)}+is%3Aissue&per_page=${input.maxResults}`,
      { resource: "search" },
    );
    return (data.items ?? []).filter((item) => !item.pull_request).map((item) => normalizeIssue(item, input.repo));
  }

  async getIssue(input: IssueReadRequest): Promise<IssueProposal> {
    const endpoint = repositoryPath(input.repo);
    if (!Number.isSafeInteger(input.number) || input.number <= 0) {
      throw new ResearchError("access_denied", "Invalid GitHub issue or pull request number.", { recoverable: false });
    }
    const data = await this.request<GitHubIssue & { pull_request?: unknown }>(`${endpoint}/issues/${input.number}`, { resource: "core" });
    if (data.pull_request) {
      throw new ResearchError("access_denied", "The requested entry is a pull request.", { recoverable: false });
    }
    return normalizeIssue(data, input.repo);
  }

  async getRepoMetadata(repo: RepoRef): Promise<RepoMetadata> {
    const raw = await this.requestRepo(repo.repo);
    const data = JSON.parse(raw.body.toString("utf8")) as {
      full_name: string;
      owner: { login: string };
      name: string;
      default_branch?: string;
      language?: string | null;
      html_url?: string;
      archived?: boolean;
      stargazers_count?: number;
      pushed_at?: string;
      private?: boolean;
      visibility?: string;
    };
    const language = typeof data.language === "string" && data.language.trim() ? data.language.trim() : undefined;
    const visibility = repoVisibility(data);
    return {
      repo: data.full_name,
      owner: data.owner.login,
      name: data.name,
      defaultBranch: data.default_branch,
      url: data.html_url,
      archived: data.archived,
      stars: data.stargazers_count,
      pushedAt: data.pushed_at,
      ...(language ? { language } : {}),
      ...(visibility ? { visibility } : {}),
    };
  }

  private async requestRepo(repo: string): Promise<RawResponse> {
    try {
      return await this.sendRaw(repositoryPath(repo), { resource: "core" });
    } catch (error) {
      rethrowVisibilityAbort(error, this.quotaWait?.signal);
      if (error instanceof ResearchError && error.code === "access_denied" && isRepoDenialStatus(httpStatusOf(error))) {
        markObservedRepoVisibility(error, { repo, visibility: "unknown", inaccessible: true });
      }
      throw error;
    }
  }

  async [VERIFY_REPO_VISIBILITY_LIVE](repo: string): Promise<ObservedRepoVisibility> {
    let canonicalRepo: string | undefined;
    try {
      const raw = await this.requestRepo(repo);
      this.quotaWait?.signal?.throwIfAborted();
      if (raw.status !== 200) {
        return { repo, visibility: "unknown" };
      }
      const parsed = JSON.parse(raw.body.toString("utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { repo, visibility: "unknown" };
      }
      const meta = parsed as { full_name?: unknown; private?: boolean; visibility?: string };
      canonicalRepo = typeof meta.full_name === "string" ? meta.full_name : undefined;
      const visibility: RepoVisibilityState = meta.private === true || meta.visibility === "private"
        ? "private"
        : meta.visibility === "internal"
          ? "internal"
          : repoVisibility(meta) ?? (meta.visibility === "public" ? "public" : "unknown");
      return {
        repo,
        ...(canonicalRepo ? { canonicalRepo } : {}),
        visibility,
      };
    } catch (error) {
      rethrowVisibilityAbort(error, this.quotaWait?.signal);
      return readObservedRepoVisibility(error) ?? {
        repo,
        ...(canonicalRepo ? { canonicalRepo } : {}),
        visibility: "unknown",
      };
    }
  }

  async resolveRevision(input: RepoRef): Promise<RevisionResolution> {
    this.assertConfigured();
    const endpoint = repositoryPath(input.repo);
    if (input.ref === "." || input.ref === "..") {
      return { unavailableReason: "The GitHub revision is invalid." };
    }
    if (isFullCommitSha(input.ref)) {
      return { sha: input.ref.toLowerCase(), ref: input.ref, source: "provider" };
    }
    try {
      const ref = !input.ref || input.ref === "HEAD"
        ? (await this.getRepoMetadata({ repo: input.repo })).defaultBranch
        : input.ref;
      if (!ref) {
        return { unavailableReason: "The repository default branch is unknown; no revision was fabricated." };
      }
      if (ref === "." || ref === "..") {
        return { unavailableReason: "The GitHub revision is invalid." };
      }
      if (isFullCommitSha(ref)) {
        return { sha: ref.toLowerCase(), ref, source: "provider" };
      }
      const sha = await this.request<string>(`${endpoint}/commits/${encodeURIComponent(ref)}`, {
        accept: "application/vnd.github.sha",
        resource: "core",
      });
      const trimmed = sha.trim();
      if (!/^[a-f0-9]{40}$/i.test(trimmed)) {
        return { unavailableReason: "GitHub did not return a 40-character commit SHA." };
      }
      return { sha: trimmed.toLowerCase(), ref, source: "provider" };
    } catch (error) {
      if (error instanceof ResearchError && (
        error.code === "provider_not_configured" ||
        error.code === "rate_limited" ||
        error.code === "access_denied"
      )) {
        throw error;
      }
      return { unavailableReason: `GitHub revision resolution failed: ${(error as Error).message}` };
    }
  }

  async getRepoTree(input: RepoRef): Promise<RepoTree> {
    this.assertConfigured();
    const endpoint = repositoryPath(input.repo);
    const revision = await this.resolveRevision(input);
    if (!("sha" in revision)) {
      throw new ResearchError("incomplete_results", revision.unavailableReason, { recoverable: true });
    }
    const data = await this.request<{
      truncated?: boolean;
      tree?: Array<{ path?: string; type?: string; sha?: string; size?: number }>;
    }>(`${endpoint}/git/trees/${revision.sha}?recursive=1`, { resource: "core" });
    if (!Array.isArray(data.tree)) {
      throw new ResearchError("incomplete_results", "GitHub did not return a repository tree.", { recoverable: true });
    }
    const entries: NonNullable<RepoTree["entries"]> = [];
    for (const entry of data.tree) {
      if ((entry.type !== "blob" && entry.type !== "tree") || typeof entry.path !== "string" || entry.path.length === 0) {
        continue;
      }
      entries.push({
        path: entry.path,
        type: entry.type,
        ...(entry.sha !== undefined ? { sha: entry.sha } : {}),
        ...(entry.size !== undefined ? { size: entry.size } : {}),
      });
    }
    return {
      repo: input.repo,
      sha: revision.sha,
      paths: entries.filter((entry) => entry.type === "blob").map((entry) => entry.path),
      entries,
      truncated: Boolean(data.truncated),
    };
  }

  async getFile(input: FileReadRequest): Promise<FileEvidence> {
    this.assertConfigured();
    const endpoint = repositoryPath(input.repo);
    const pathParts = input.path.split("/");
    if (pathParts.some((part) => !part || part === "." || part === "..")) {
      return {
        provider: "github",
        repo: input.repo,
        path: input.path,
        ref: input.ref,
        readStatus: "unavailable",
        unavailableReason: "The requested path must identify a repository file.",
      };
    }
    try {
      const revision = await this.resolveRevision({ repo: input.repo, ref: input.ref });
      if (!("sha" in revision)) {
        return {
          provider: "github",
          repo: input.repo,
          path: input.path,
          ref: input.ref,
          readStatus: "unavailable",
          unavailableReason: revision.unavailableReason,
        };
      }
      const encodedPath = pathParts.map(encodeURIComponent).join("/");
      const contentPath = `${endpoint}/contents/${encodedPath}?ref=${revision.sha}`;
      const base: FileEvidenceBase = { provider: "github", repo: input.repo, path: input.path, ref: input.ref };
      let metadataFrame: RawResponse;
      try {
        metadataFrame = await this.sendRaw(contentPath, {
          accept: OBJECT_CONTENT_ACCEPT,
          resource: "core",
          allowOversized: true,
        });
      } catch (error) {
        if (httpStatusOf(error) === 404) {
          const check = await this.verifyPublicMissingFile(endpoint, input.repo, revision.sha, input.ref);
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
          if (error instanceof ResearchError) {
            const { confirmed: _confirmed, ...observed } = check;
            throw markObservedRepoVisibility(error, observed);
          }
        }
        throw error;
      }
      if (metadataFrame.oversized) {
        return {
          ...base,
          readStatus: "unavailable",
          unavailableReason: "The file exceeds GitHub's 100 MiB file read limit.",
        };
      }
      const data = JSON.parse(metadataFrame.body.toString("utf8")) as GitHubContentResponse;
      const path = data.path ?? input.path;
      base.path = path;
      if (data.size !== undefined && data.size > MAX_FILE_BYTES) {
        return {
          ...base,
          readStatus: "unavailable",
          unavailableReason: "The file exceeds GitHub's 100 MiB file read limit.",
          byteLength: data.size,
        };
      }
      if (Array.isArray(data) || data.submodule_git_url || data.target
          || (data.type !== undefined && data.type !== "file")
          || !(data.content !== undefined || data.sha)) {
        return { ...base, readStatus: "unavailable", unavailableReason: "GitHub did not return readable file content." };
      }
      let bytes = base64Content(data);
      if (!bytes || (data.size !== undefined && bytes.length !== data.size)) {
        bytes = await this.readRawFile(contentPath, endpoint, data);
      }
      if (!bytes || (data.size !== undefined && bytes.length !== data.size)) {
        return {
          ...base,
          readStatus: "unavailable",
          unavailableReason: "GitHub did not return the full file content.",
          byteLength: data.size,
        };
      }
      if (bytes.length > MAX_FILE_BYTES) {
        return {
          ...base,
          readStatus: "unavailable",
          unavailableReason: "The file exceeds GitHub's 100 MiB file read limit.",
          byteLength: bytes.length,
        };
      }
      // GitHub Contents API dereferences symlinks to target bytes while keeping the
      // symlink's path and type:"file"; require a valid committed git blob SHA
      // before binding an immutable resolvedRevision or returning content.
      if (typeof data.sha !== "string" || !isFullCommitSha(data.sha)
          || gitBlobSha(bytes) !== data.sha.toLowerCase()) {
        return {
          ...base,
          readStatus: "unavailable",
          unavailableReason:
            "GitHub returned file content without a matching committed git blob SHA (for example, a dereferenced symlink).",
        };
      }
      return {
        ...base,
        ...sliceFile(bytes, input),
        ...(path === input.path ? { resolvedRevision: revision.sha } : {}),
        url: `https://github.com/${endpoint.slice("/repos/".length)}/blob/${revision.sha}/${encodedPath}`,
      };
    } catch (error) {
      if (error instanceof ResearchError && (
        error.code === "provider_not_configured" ||
        error.code === "rate_limited" ||
        error.code === "access_denied"
      )) {
        throw error;
      }
      return {
        provider: "github",
        repo: input.repo,
        path: input.path,
        ref: input.ref,
        readStatus: "unavailable",
        unavailableReason: (error as Error).message,
      };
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
      const raw = await this.requestRepo(requestedRepo);
      if (raw.status !== 200) return { confirmed: false, repo: requestedRepo, visibility: "unknown" };
      const parsed = JSON.parse(raw.body.toString("utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { confirmed: false, repo: requestedRepo, visibility: "unknown" };
      }
      const meta = parsed as { full_name?: unknown; private?: boolean; visibility?: string; default_branch?: unknown };
      canonicalRepo = typeof meta.full_name === "string" ? meta.full_name : undefined;
      defaultBranch = typeof meta.default_branch === "string" ? meta.default_branch : undefined;
      visibility = repoVisibility(meta) ?? inferRepoVisibility(meta);
      if (visibility !== "public") {
        return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility };
      }
      if (!canonicalRepo || canonicalRepo.toLowerCase() !== requestedRepo.toLowerCase()) {
        return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility: "unknown" };
      }
    } catch (error) {
      if (error instanceof ResearchError && (error.code === "rate_limited" || error.code === "provider_not_configured")) {
        throw markObservedRepoVisibility(error, { repo: requestedRepo, canonicalRepo, visibility: "unknown" });
      }
      return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility: "unknown", ...readObservedRepoVisibility(error) };
    }

    const refToVerify = inputRef && inputRef !== "HEAD"
      ? (/^[a-f0-9]{40}$/i.test(inputRef) ? sha : inputRef)
      : defaultBranch;
    if (!refToVerify || refToVerify === "." || refToVerify === "..") {
      return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility: "unknown" };
    }

    try {
      const commitFrame = await this.sendRaw(`${rootEndpoint}/commits/${encodeURIComponent(refToVerify)}`, {
        accept: "application/vnd.github.sha",
        resource: "core",
      });
      if (commitFrame.status !== 200) {
        return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility: "unknown" };
      }
      const resolvedSha = commitFrame.body.toString("utf8").trim().toLowerCase();
      if (!/^[a-f0-9]{40}$/.test(resolvedSha) || resolvedSha !== sha.toLowerCase()) {
        return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility: "unknown" };
      }
      return { confirmed: true, canonicalRepo };
    } catch (error) {
      if (error instanceof ResearchError && (error.code === "rate_limited" || error.code === "provider_not_configured")) {
        throw markObservedRepoVisibility(error, { repo: requestedRepo, canonicalRepo, visibility: "unknown" });
      }
      return { confirmed: false, repo: requestedRepo, canonicalRepo, visibility: "unknown" };
    }
  }

  private async readRawFile(
    contentPath: string,
    repoEndpoint: string,
    metadata: GitHubContentResponse,
  ): Promise<Buffer | undefined> {
    const blobSha = metadata.sha;
    const hasBlobFallback = blobSha !== undefined && isFullCommitSha(blobSha);
    try {
      const frame = await this.sendRaw(contentPath, { accept: RAW_CONTENT_ACCEPT, resource: "core" });
      if (metadata.size === undefined || metadata.size === frame.body.length) return frame.body;
    } catch (error) {
      const status = httpStatusOf(error);
      if (!(error instanceof ResearchError) || !hasBlobFallback || error.code === "rate_limited"
          || error.code === "provider_not_configured" || error.code === "access_denied" || status === 401) {
        throw error;
      }
    }
    if (!hasBlobFallback) return undefined;
    const blobFrame = await this.sendRaw(`${repoEndpoint}/git/blobs/${blobSha}`, {
      accept: RAW_CONTENT_ACCEPT,
      resource: "core",
    });
    const decoded = decodeBlobFrame(blobFrame, blobSha);
    return metadata.size === undefined || decoded.length === metadata.size ? decoded : undefined;
  }

  async getPullRequest(input: { repo: string; number: number }): Promise<PullRequestDetail> {
    this.assertConfigured();
    const endpoint = repositoryPath(input.repo);
    if (!Number.isSafeInteger(input.number) || input.number <= 0) {
      throw new ResearchError("access_denied", "Invalid GitHub issue or pull request number.", { recoverable: false });
    }
    const path = `${endpoint}/pulls/${input.number}`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const prBefore = await this.request<GitHubPullRequest>(path, { resource: "core" });
      if (!prBefore.base?.sha || !prBefore.head?.sha) {
        throw new ResearchError("incomplete_results", "GitHub returned incomplete pull request metadata.");
      }
      if (prBefore.changed_files !== undefined && prBefore.changed_files > MAX_PR_FILES) {
        throw new ResearchError("incomplete_results", "The pull request exceeds GitHub's 3,000-file REST limit.");
      }
      const files = await this.paginatePullRequestFiles(`${path}/files`);
      const prAfter = await this.request<GitHubPullRequest>(path, { resource: "core" });
      if (!prAfter.base?.sha || !prAfter.head?.sha
          || prAfter.base.sha !== prBefore.base.sha
          || prAfter.head.sha !== prBefore.head.sha
          || prAfter.changed_files !== prBefore.changed_files) {
        if (attempt === 0) continue;
        throw new ResearchError("incomplete_results", "GitHub pull request commits changed while reading changed files.");
      }
      if (prAfter.changed_files !== undefined && files.length !== prAfter.changed_files
          || new Set(files.map((file) => file.filename)).size !== files.length) {
        throw new ResearchError("incomplete_results", "GitHub returned an incomplete pull request file list.");
      }
      return {
        repo: input.repo,
        number: prAfter.number,
        title: prAfter.title,
        state: prAfter.state,
        url: prAfter.html_url,
        createdAt: prAfter.created_at,
        updatedAt: prAfter.updated_at,
        mergedAt: prAfter.merged_at ?? undefined,
        body: prAfter.body ?? "",
        baseRef: prAfter.base.ref,
        headRef: prAfter.head.ref,
        baseSha: prAfter.base.sha,
        headSha: prAfter.head.sha,
        files: files.map(({ filename, previous_filename, status, additions, deletions, patch }) => ({
          path: filename,
          previousPath: previous_filename,
          status,
          additions,
          deletions,
          patch,
        })),
      };
    }
    throw new ResearchError("incomplete_results", "GitHub pull request commits changed while reading changed files.");
  }

  private async paginatePullRequestFiles(path: string): Promise<GitHubPullRequestFile[]> {
    const files: GitHubPullRequestFile[] = [];
    const maxPages = Math.ceil(MAX_PR_FILES / PR_FILES_PAGE_SIZE);
    for (let page = 1; page <= maxPages; page += 1) {
      const { data: rows, headers } = await this.requestWithHeaders<GitHubPullRequestFile[]>(
        `${path}?per_page=${PR_FILES_PAGE_SIZE}&page=${page}`,
        { resource: "core" },
      );
      if (!Array.isArray(rows)) {
        throw new ResearchError("incomplete_results", "GitHub did not return a list.");
      }
      files.push(...rows);
      if (!hasNextLink(headers.get("link"))) break;
    }
    return files.slice(0, MAX_PR_FILES);
  }
}

interface RawResponse {
  status: number;
  headers: Headers;
  body: Buffer;
  oversized: boolean;
}

interface GitHubContentResponse {
  path?: string;
  content?: string;
  encoding?: string;
  size?: number;
  type?: string;
  sha?: string;
  target?: string | null;
  submodule_git_url?: string | null;
}

interface GitHubPullRequest {
  number: number;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  html_url: string;
  created_at: string;
  updated_at: string;
  merged_at?: string | null;
  base?: { ref: string; sha: string };
  head?: { ref: string; sha: string };
  changed_files?: number;
}

interface GitHubPullRequestFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

interface GitHubIssue {
  repository_url?: string;
  number: number;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  html_url: string;
  created_at: string;
  updated_at: string;
}

function httpStatusOf(error: unknown): number | undefined {
  return error instanceof ResearchError
    ? (error as ResearchError & { [HTTP_STATUS]?: number })[HTTP_STATUS]
    : undefined;
}

function withHttpStatus(error: ResearchError, status: number): ResearchError {
  Object.defineProperty(error, HTTP_STATUS, { value: status, enumerable: false });
  return error;
}

async function readResponseBuffer(response: Response): Promise<Buffer> {
  if (typeof response.arrayBuffer === "function") {
    return Buffer.from(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
  }
  const text = await response.text().catch(() => "");
  return Buffer.from(text, "utf8");
}

function base64Content(data: GitHubContentResponse): Buffer | undefined {
  if (data.encoding !== "base64" || typeof data.content !== "string") return undefined;
  return Buffer.from(data.content, "base64");
}

function decodeBlobFrame(frame: RawResponse, sha: string): Buffer {
  const contentType = frame.headers.get("content-type") ?? "";
  if (/^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType)) {
    try {
      const parsed = JSON.parse(frame.body.toString("utf8")) as GitHubContentResponse | undefined;
      if (parsed?.sha?.toLowerCase() === sha.toLowerCase()) {
        const bytes = base64Content(parsed);
        if (bytes) return bytes;
      }
    } catch {
      // A raw blob with a JSON content type may contain arbitrary source bytes.
    }
  }
  return frame.body;
}

function gitBlobSha(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function reportsOversizedError(status: number, bodyText: string): boolean {
  if (status === 413) return true;
  if (status !== 403 && status !== 422) return false;
  try {
    const parsed = JSON.parse(bodyText) as { message?: string; errors?: Array<{ code?: string }> } | undefined;
    return parsed?.errors?.some(({ code }) => code === "too_large") === true
      || /(?:100\s*Mi?B|100\s*megabytes)/i.test(parsed?.message ?? "");
  } catch {
    return false;
  }
}

function hasNextLink(link: string | null): boolean {
  return /;\s*rel="next"(?:\s*[;,]|\s*$)/.test(link ?? "");
}

function quoteQualifier(value: string): string {
  const trimmed = value.trim();
  return /[\s"\\]/.test(trimmed) ? JSON.stringify(trimmed) : trimmed;
}

function normalizeIssue(issue: GitHubIssue, fallbackRepo?: string): IssueProposal {
  const repo = issue.repository_url?.replace(/^https:\/\/api\.github\.com\/repos\//, "") ?? fallbackRepo ?? "";
  return { repo, number: issue.number, title: issue.title, body: issue.body ?? "", state: issue.state, url: issue.html_url, createdAt: issue.created_at, updatedAt: issue.updated_at };
}

/** Convert probe syntax ("a" "b" path:foo) to GitHub code-search qualifiers. */
export function toGitHubQuery(query: string): string {
  return query
    .replace(/path:(\S+)/g, "path:$1")
    .replace(/\s+/g, " ")
    .trim();
}

function parseRateLimitHeaders(headers: Headers, resource: QuotaResource, nowMs: number): RateLimitHeaderUpdate {
  const reported = headers.get("x-ratelimit-resource");
  const reset = parseNonNegative(headers.get("x-ratelimit-reset"));
  const retry = headers.get("retry-after");
  const retrySeconds = parseNonNegative(retry);
  const retryDate = retry === null ? Number.NaN : Date.parse(retry);
  return {
    resource: reported === "core" || reported === "search" || reported === "code_search" || reported === "graphql"
      ? reported
      : resource,
    limit: parseNonNegative(headers.get("x-ratelimit-limit")),
    remaining: parseNonNegative(headers.get("x-ratelimit-remaining")),
    resetsAt: reset !== undefined && reset <= 8.64e12 ? reset * 1_000 : undefined,
    retryAfterMs: retrySeconds !== undefined
      ? retrySeconds * 1_000
      : Number.isFinite(retryDate) ? Math.max(0, retryDate - nowMs) : undefined,
  };
}

function parseNonNegative(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function extractGitHubMessage(body: string): string {
  if (!body) return "";
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    return typeof parsed?.message === "string" ? parsed.message : body;
  } catch {
    return body;
  }
}
