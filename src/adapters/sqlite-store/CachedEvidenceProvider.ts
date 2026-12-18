import { setTimeout as sleep } from "node:timers/promises";
import { Effect } from "effect";
import { ResearchError } from "../../core/errors.js";
import type { EvidenceProvider, FileEvidence, FileReadRequest, RepoRef, RepoSearchQuery } from "../../core/ports/EvidenceProvider.js";
import type { QuotaResource } from "../../core/ports/QuotaCoordinator.js";
import type { SearchProbe } from "../../schemas/index.js";
import { isImmutableSha, searchQueryRedactor } from "./privacy.js";
import { hashSearchCacheKey, type SqliteCacheStore } from "./SqliteCacheStore.js";
import type { SqliteQuotaCoordinator } from "./SqliteQuotaCoordinator.js";

export interface CachedEvidenceProviderOptions {
  readonly ttlMs?: number;
  readonly metadataTtlMs?: number;
  readonly maxWaitMs?: number;
  /** Supply known visibility when the provider's normalized responses omit it. */
  readonly repoIsPrivate?: (repo: string) => boolean | undefined;
}

interface CachedFile {
  readonly metadata: Omit<FileEvidence, "content">;
  readonly sha: string;
}

export class CachedEvidenceProvider implements EvidenceProvider {
  readonly name: EvidenceProvider["name"];
  readonly resolveRevision?: EvidenceProvider["resolveRevision"];
  readonly getRepoTree?: EvidenceProvider["getRepoTree"];
  readonly searchIssues?: EvidenceProvider["searchIssues"];
  readonly getIssue?: EvidenceProvider["getIssue"];
  readonly listPullRequests?: EvidenceProvider["listPullRequests"];
  readonly getPullRequest?: EvidenceProvider["getPullRequest"];
  readonly searchPullRequests?: EvidenceProvider["searchPullRequests"];
  readonly cloneRepo?: EvidenceProvider["cloneRepo"];
  private readonly ttlMs: number;
  private readonly metadataTtlMs: number;
  private readonly maxWaitMs: number;
  private readonly privateRepos = new Set<string>();

  constructor(
    private readonly provider: EvidenceProvider,
    private readonly cache: SqliteCacheStore,
    private readonly quota: SqliteQuotaCoordinator,
    private readonly options: CachedEvidenceProviderOptions = {},
  ) {
    this.name = provider.name;
    this.ttlMs = options.ttlMs ?? 300_000;
    this.metadataTtlMs = options.metadataTtlMs ?? 60_000;
    this.maxWaitMs = options.maxWaitMs ?? 5_000;

    const resolveRevision = provider.resolveRevision?.bind(provider);
    if (resolveRevision) {
      this.resolveRevision = (input) => this.cacheRepoRead("resolveRevision", input, () => resolveRevision(input),
        (result) => "sha" in result && isImmutableSha(result.sha), isImmutableSha(input.ref) ? undefined : this.ttlMs);
    }
    const getRepoTree = provider.getRepoTree?.bind(provider);
    if (getRepoTree) {
      this.getRepoTree = (input) => this.cacheRepoRead("getRepoTree", input, () => getRepoTree(input),
        (result) => isImmutableSha(input.ref) && result.truncated !== true);
    }
    const searchIssues = provider.searchIssues?.bind(provider);
    if (searchIssues) this.searchIssues = (input) => this.call("search", () => searchIssues(input));
    const getIssue = provider.getIssue?.bind(provider);
    if (getIssue) this.getIssue = (input) => this.call("core", () => getIssue(input));
    const listPullRequests = provider.listPullRequests?.bind(provider);
    if (listPullRequests) this.listPullRequests = (input) => this.call("core", () => listPullRequests(input));
    const getPullRequest = provider.getPullRequest?.bind(provider);
    if (getPullRequest) this.getPullRequest = (input) => this.call("core", () => getPullRequest(input));
    const searchPullRequests = provider.searchPullRequests?.bind(provider);
    if (searchPullRequests) this.searchPullRequests = (input) => this.call("search", () => searchPullRequests(input));
    this.cloneRepo = provider.cloneRepo?.bind(provider);
  }

  searchCapabilities() {
    return this.provider.searchCapabilities();
  }

  searchCode(probes: SearchProbe[]) {
    return this.cacheSearch("code_search", probes, probes.map(({ query }) => query),
      () => this.provider.searchCode(probes), Math.max(1, probes.length),
      (rows) => rows.map(({ raw, ...result }) => result));
  }

  searchRepos(query: RepoSearchQuery) {
    return this.cacheSearch("search", query, [query.query], () => this.provider.searchRepos(query), 1);
  }

  getRepoMetadata(input: RepoRef) {
    return this.cacheRepoRead("getRepoMetadata", input, () => this.provider.getRepoMetadata(input), () => true, this.metadataTtlMs);
  }

  async getFile(input: FileReadRequest): Promise<FileEvidence> {
    const key = this.key("getFile", input);
    const immutable = isImmutableSha(input.ref);
    if (immutable && this.cache.persistPublicShaBlobs && this.canPersist(this.isPrivate(input.repo, input))) {
      const cached = await Effect.runPromise(this.cache.getValidator<CachedFile>(key));
      if (cached) {
        const blob = await Effect.runPromise(this.cache.getPublicBlob(input.repo, cached.value.sha));
        if (blob) return { ...cached.value.metadata, content: Buffer.from(blob.bytes).toString("utf8") };
      }
    }
    const result = await this.call("core", () => this.provider.getFile(input));
    const isPrivate = this.isPrivate(input.repo, result);
    if (immutable && result.content !== undefined && !result.unavailableReason && result.readStatus !== "unavailable" &&
      !result.isBinary && !result.lfsPointer && (!result.resolvedRevision || result.resolvedRevision.toLowerCase() === input.ref?.toLowerCase()) &&
      this.canPersist(isPrivate)) {
      const { content, ...metadata } = result;
      await Effect.runPromise(this.cache.putFileExcerpt(key, { repo: input.repo, repoIsPrivate: isPrivate, value: metadata }, content));
    }
    return result;
  }

  private key(operation: string, input: unknown): string {
    return hashSearchCacheKey([this.name, this.quota.authScopeHash, operation, input]);
  }

  private isPrivate(repo: string, value?: unknown): boolean {
    const label = repo.toLowerCase();
    if (hasPrivateFlag(value)) this.privateRepos.add(label);
    return this.privateRepos.has(label) || this.options.repoIsPrivate?.(repo) === true;
  }

  private canPersist(isPrivate: boolean): boolean {
    return this.cache.privacyPolicy !== "disabled" && (!isPrivate || this.cache.persistPrivateEvidence);
  }

  private async cacheSearch<T extends { repo: string; truncated?: boolean; path?: string; probeId?: string }>(
    resource: "code_search" | "search",
    input: unknown,
    rawQueries: string[],
    run: () => Promise<T[]>,
    units: number,
    toCache: (rows: T[]) => T[] = (rows) => rows,
  ): Promise<T[]> {
    const key = this.key(resource, input);
    const cached = await Effect.runPromise(this.cache.getSearch(key));
    if (cached) {
      const rows = cached.value as T[];
      if (rows.every((row) => this.canPersist(this.isPrivate(row.repo, row)))) return rows;
    }
    const rows = await this.call(resource, run, units);
    const isPrivate = rows.map((row) => this.isPrivate(row.repo, row)).includes(true);
    const redactSearch = searchQueryRedactor(rawQueries);
    const cacheable = rows.every(({ repo, path, probeId, truncated }) => truncated !== true &&
      repo === redactSearch(repo, "repo") && (path === undefined || path === redactSearch(path, "path")) &&
      (probeId === undefined || probeId === redactSearch(probeId, "probeId")));
    if (this.canPersist(isPrivate) && cacheable) {
      await Effect.runPromise(this.cache.putSearch(key, { value: toCache(rows), expiresAt: this.cache.now() + this.ttlMs },
        { resource, rawQueries, repoIsPrivate: isPrivate }));
    }
    return rows;
  }

  private async cacheRepoRead<T>(
    operation: string,
    input: RepoRef,
    run: () => Promise<T>,
    cacheable: (value: T) => boolean,
    ttl?: number,
  ): Promise<T> {
    const key = this.key(operation, input);
    if (this.canPersist(this.isPrivate(input.repo, input))) {
      const cached = await Effect.runPromise(this.cache.getValidator<T>(key));
      if (cached && this.canPersist(this.isPrivate(input.repo, cached.value))) return cached.value;
    }
    const value = await this.call("core", run);
    const isPrivate = this.isPrivate(input.repo, value);
    if (this.canPersist(isPrivate) && cacheable(value)) {
      await Effect.runPromise(this.cache.putValidator(key, {
        value, repo: input.repo, repoIsPrivate: isPrivate, expiresAt: ttl === undefined ? undefined : this.cache.now() + ttl,
      }));
    }
    return value;
  }

  private async call<T>(resource: QuotaResource, run: () => Promise<T>, units = 1): Promise<T> {
    const deadline = performance.now() + this.maxWaitMs;
    let attempt = await Effect.runPromise(this.quota.tryReserveWithWait(resource, units));
    while (!attempt.allowed) {
      if (attempt.waitMs > deadline - performance.now()) {
        throw new ResearchError("rate_limited", `Provider quota unavailable for ${resource} (${attempt.reason}).`);
      }
      await sleep(attempt.waitMs);
      attempt = await Effect.runPromise(this.quota.tryReserveWithWait(resource, units));
    }
    try {
      return await run();
    } catch (error) {
      // A missing provider configuration is a local pre-flight failure.
      if (error instanceof ResearchError && error.code === "provider_not_configured") {
        await Effect.runPromise(attempt.reservation.release());
      }
      throw error;
    }
  }
}

function hasPrivateFlag(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  if (row.private === true || row.repoIsPrivate === true || row.visibility === "private" || row.visibility === "internal") return true;
  const raw = row.raw as { repository?: { private?: boolean; visibility?: string }; private?: boolean } | undefined;
  return raw?.private === true || raw?.repository?.private === true ||
    raw?.repository?.visibility === "private" || raw?.repository?.visibility === "internal";
}
