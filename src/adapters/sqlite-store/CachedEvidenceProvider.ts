import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Effect } from "effect";
import { ResearchError } from "../../core/errors.js";
import type { EvidenceProvider, FileEvidence, FileReadRequest, RepoRef, RepoSearchQuery } from "../../core/ports/EvidenceProvider.js";
import type { QuotaResource } from "../../core/ports/QuotaCoordinator.js";
import {
  collectRepoAliases,
  isCachedVisibilityResult,
  LocalQuotaRefusal,
  markCachedVisibilityResult,
  markObservedRepoVisibility,
  readLiveRepoVisibility,
  readObservedRepoVisibility,
  rethrowVisibilityAbort,
  VERIFY_REPO_VISIBILITY_LIVE,
  type ObservedRepoVisibility,
} from "../../core/ports/ResearchRuntime.js";
import { attachSearchReceipts, cachedSearchReceipt, canCacheCodeSearch, decodeCodeSearch, encodeCodeSearch, searchReceipt } from "../../core/ports/searchCodeReceipt.js";
import type { SearchProbe } from "../../schemas/index.js";
import { runDeadlineOf } from "../quotaWait.js";
import { isImmutableSha, redactCacheText, searchQueryRedactor } from "./privacy.js";
import { hashSearchCacheKey, type SqliteCacheStore } from "./SqliteCacheStore.js";
import type { SqliteQuotaCoordinator } from "./SqliteQuotaCoordinator.js";

export interface CachedEvidenceProviderOptions {
  readonly ttlMs?: number;
  readonly metadataTtlMs?: number;
  readonly maxWaitMs?: number;
  readonly signal?: AbortSignal;
  /** Supply known visibility when the provider's normalized responses omit it. */
  readonly repoIsPrivate?: (repo: string) => boolean | undefined;
}

type RepoVisibility = "public" | "private" | "unknown";

interface CachedFileMetadata {
  readonly file: Omit<FileEvidence, "content">;
  readonly visibility?: RepoVisibility;
}

interface CachedFile {
  readonly metadata: CachedFileMetadata | Omit<FileEvidence, "content">;
  readonly sha: string;
}

interface CachedRepoEntry<T> {
  readonly value: T;
  readonly visibility?: RepoVisibility;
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
  private readonly repoVisibilities = new Map<string, RepoVisibility>();
  private readonly repoAliases = new Map<string, Set<string>>();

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

  get quotaCoordinator(): SqliteQuotaCoordinator {
    return this.quota;
  }

  searchCapabilities() {
    return this.provider.searchCapabilities();
  }

  searchCode(probes: SearchProbe[], options?: { limit?: number }) {
    const key = options?.limit === undefined ? probes : { probes, limit: options.limit };
    return this.cacheSearch("code_search", key, probes.map(({ query }) => query),
      () => this.provider.searchCode(probes, options), Math.max(1, probes.length),
      probes.filter(({ kind }) => kind !== "repo_search").map(({ id }) => id));
  }

  searchRepos(query: RepoSearchQuery) {
    return this.cacheSearch("search", query, [query.query], () => this.provider.searchRepos(query), 1);
  }

  getRepoMetadata(input: RepoRef) {
    return this.cacheRepoRead("getRepoMetadata", input, () => this.provider.getRepoMetadata(input), () => true, this.metadataTtlMs);
  }

  async [VERIFY_REPO_VISIBILITY_LIVE](repo: string, signal = this.options.signal): Promise<ObservedRepoVisibility> {
    signal?.throwIfAborted();
    let observed: ObservedRepoVisibility;
    try {
      observed = await this.call("core", () => readLiveRepoVisibility(this.provider, repo, signal), 1, signal);
    } catch (error) {
      rethrowVisibilityAbort(error, signal);
      observed = readObservedRepoVisibility(error) ?? { repo, visibility: "unknown" };
    }
    signal?.throwIfAborted();
    const alreadyPrivate =
      this.repoVisibilities.get(repo.toLowerCase()) === "private" ||
      (observed.canonicalRepo !== undefined && this.repoVisibilities.get(observed.canonicalRepo.toLowerCase()) === "private");
    if (observed.visibility === "public" && alreadyPrivate) {
      this.linkAlias(repo, observed.canonicalRepo);
      return {
        repo,
        ...(observed.canonicalRepo ? { canonicalRepo: observed.canonicalRepo } : {}),
        visibility: "private",
      };
    }
    await this.applyObservedVisibility(repo, observed);
    return observed;
  }

  async getFile(input: FileReadRequest): Promise<FileEvidence> {
    const key = this.key("getFile:v2", input);
    const immutable = isImmutableSha(input.ref);
    if (immutable && this.cache.persistPublicShaBlobs && this.cache.privacyPolicy !== "disabled"
        && this.classifyVisibility(input.repo, input, { recordPublic: false }) !== "private") {
      const cached = await Effect.runPromise(this.cache.getValidator<CachedFile>(key));
      if (cached) {
        const unwrapped = unwrapCachedFile(cached.value.metadata);
        const vis = await this.resolveCachedVisibility(input.repo, unwrapped.file, unwrapped.visibility);
        if (this.canPersistVisibility(vis) && unwrapped.file.errorKind !== "not_found"
            && isImmutableSha(unwrapped.file.resolvedRevision)
            && unwrapped.file.resolvedRevision.toLowerCase() === input.ref!.toLowerCase()) {
          const blob = await Effect.runPromise(this.cache.getPublicBlob(input.repo, cached.value.sha));
          if (blob && blob.redacted !== true && gitBlobSha(blob.bytes) === cached.value.sha.toLowerCase()) {
            return {
              ...unwrapped.file,
              errorKind: unwrapped.file.errorKind === "unavailable" ? "unavailable" : undefined,
              content: Buffer.from(blob.bytes).toString("utf8"),
            };
          }
        }
      }
    }
    let result: FileEvidence;
    try {
      result = await this.call("core", () => this.provider.getFile(input));
      this.options.signal?.throwIfAborted();
    } catch (error) {
      rethrowVisibilityAbort(error, this.options.signal);
      const observed = readObservedRepoVisibility(error);
      if (observed) {
        await this.applyObservedVisibility(input.repo, observed);
      } else if (error instanceof ResearchError && error.code === "access_denied") {
        this.downgradeToUnknown(input.repo);
      }
      throw error;
    }
    const observedResult = readObservedRepoVisibility(result);
    if (observedResult) await this.applyObservedVisibility(input.repo, observedResult);
    if (result.errorKind === "not_found" && "content" in result) {
      const { content: _discarded, ...sanitized } = result;
      result = observedResult ? markObservedRepoVisibility(sanitized, observedResult) : sanitized;
    }
    const canWriteShape =
      immutable && result.errorKind !== "not_found" && result.content !== undefined && !result.unavailableReason
      && result.readStatus !== "unavailable"
      && !result.isBinary && !result.lfsPointer
      && isImmutableSha(result.resolvedRevision) && result.resolvedRevision.toLowerCase() === input.ref!.toLowerCase()
      && redactCacheText(result.content) === result.content
      && this.cache.privacyPolicy !== "disabled";
    // Never authorize new persistence from SQLite-cached or stale session state without a post-read live check.
    let persistVis: RepoVisibility = this.classifyVisibility(input.repo, result, { recordPublic: false });
    if (canWriteShape && !this.cache.persistPrivateEvidence && persistVis === "public") {
      const directlyConfirmed =
        observedResult?.visibility === "public" ||
        hasPublicFlag(result) ||
        this.options.repoIsPrivate?.(input.repo) === false;
      if (!directlyConfirmed) {
        const liveCheck = await this[VERIFY_REPO_VISIBILITY_LIVE](input.repo);
        result = markObservedRepoVisibility(Object.isExtensible(result) ? result : { ...result }, liveCheck);
        persistVis = liveCheck.visibility === "public"
          ? "public"
          : liveCheck.visibility === "private" || liveCheck.visibility === "internal"
            ? "private"
            : "unknown";
      }
    }
    if (canWriteShape && this.canPersistVisibility(persistVis) && result.content !== undefined) {
      const { content, ...file } = result;
      await Effect.runPromise(this.cache.putFileExcerpt(key, {
        repo: input.repo,
        repoIsPrivate: persistVis !== "public",
        value: { file, visibility: persistVis } satisfies CachedFileMetadata,
      }, content));
    }
    return result;
  }

  private key(operation: string, input: unknown): string {
    return hashSearchCacheKey([this.name, this.quota.authScopeHash, operation, input]);
  }

  private linkAlias(a: string | undefined, b: string | undefined): void {
    if (!a || !b) return;
    const left = a.toLowerCase();
    const right = b.toLowerCase();
    if (left === right) return;
    let leftSet = this.repoAliases.get(left);
    if (!leftSet) this.repoAliases.set(left, leftSet = new Set());
    leftSet.add(right);
    let rightSet = this.repoAliases.get(right);
    if (!rightSet) this.repoAliases.set(right, rightSet = new Set());
    rightSet.add(left);
  }

  private setRepoVisibility(repo: string, state: RepoVisibility): void {
    const apply = (label: string) => {
      const prev = this.repoVisibilities.get(label);
      if (state === "private") {
        this.repoVisibilities.set(label, "private");
        return;
      }
      if (prev === "private") return;
      this.repoVisibilities.set(label, state);
    };
    const key = repo.toLowerCase();
    if (state === "public") {
      apply(key);
      return;
    }
    for (const name of collectRepoAliases(this.repoAliases, key)) {
      apply(name);
    }
  }

  private downgradeToUnknown(repo: string | undefined): void {
    if (!repo) return;
    this.setRepoVisibility(repo, "unknown");
  }

  private async applyObservedVisibility(repo: string, observed: ObservedRepoVisibility): Promise<void> {
    const { canonicalRepo, visibility, inaccessible } = observed;
    this.linkAlias(repo, canonicalRepo);
    const nonPublic = visibility === "private" || visibility === "internal";
    this.setRepoVisibility(repo, nonPublic ? "private" : visibility);
    if (visibility === "public" && canonicalRepo) this.setRepoVisibility(canonicalRepo, "public");
    // Unknown visibility restricts this run. Shared evidence requires a definitive live denial to clear.
    if ((!nonPublic && !inaccessible) || this.cache.privacyPolicy === "disabled") return;
    for (const alias of collectRepoAliases(this.repoAliases, repo.toLowerCase())) {
      await Effect.runPromise(Effect.option(this.cache.clear({ repo: alias, includeValidators: true })));
    }
  }

  private classifyVisibility(
    repo: string,
    value?: unknown,
    options: { storedVisibility?: RepoVisibility; recordPublic?: boolean; authoritative?: boolean } = {},
  ): RepoVisibility {
    const label = repo.toLowerCase();
    const known = this.repoVisibilities.get(label);
    if (hasPrivateFlag(value) || options.storedVisibility === "private") {
      this.setRepoVisibility(repo, "private");
      return "private";
    }
    const configured = this.options.repoIsPrivate?.(repo);
    if (configured === true) {
      this.setRepoVisibility(repo, "private");
      return "private";
    }
    if (known === "private") return "private";
    if (options.authoritative === true) {
      if (hasPublicFlag(value) || configured === false) {
        if (options.recordPublic !== false) this.setRepoVisibility(repo, "public");
        return "public";
      }
      this.setRepoVisibility(repo, "unknown");
      return "unknown";
    }
    if (known === "unknown") return "unknown";
    if (hasPublicFlag(value) || configured === false || (options.recordPublic === false && options.storedVisibility === "public")) {
      if (options.recordPublic !== false) this.setRepoVisibility(repo, "public");
      return "public";
    }
    return known ?? "unknown";
  }

  private async resolveCachedVisibility(repo: string, value?: unknown, storedVisibility?: RepoVisibility): Promise<RepoVisibility> {
    const classified = this.classifyVisibility(repo, value, { storedVisibility, recordPublic: false });
    if (classified !== "unknown") return classified;
    if (this.cache.privacyPolicy === "disabled") return "unknown";
    const meta = await Effect.runPromise(this.cache.getValidator<unknown>(this.key("getRepoMetadata", { repo })));
    if (!meta) return "unknown";
    const unwrapped = unwrapRepoEntry(meta.value);
    return this.classifyVisibility(repo, unwrapped.value, { storedVisibility: unwrapped.visibility, recordPublic: false });
  }

  private canPersistVisibility(visibility: RepoVisibility): boolean {
    return this.cache.privacyPolicy !== "disabled" && (this.cache.persistPrivateEvidence || visibility === "public");
  }

  private async cacheSearch<T extends { repo: string; truncated?: boolean; path?: string; probeId?: string; raw?: unknown }>(
    resource: "code_search" | "search",
    input: unknown,
    rawQueries: string[],
    run: () => Promise<T[]>,
    units: number,
    codeProbeIds?: string[],
  ): Promise<T[]> {
    const key = this.key(resource, input);
    const cached = await Effect.runPromise(this.cache.getSearch(key));
    const stored = codeProbeIds ? decodeCodeSearch<T>(cached?.value, codeProbeIds)
      : Array.isArray(cached?.value) ? cached.value as T[] : undefined;
    if (stored) {
      const visibilities = await Promise.all(stored.map((row) => this.resolveCachedVisibility(row.repo, row)));
      if (visibilities.every((vis) => this.canPersistVisibility(vis))) {
        const rows = stored.map((row) => markCachedVisibilityResult(row));
        if (!codeProbeIds) return rows;
        return attachSearchReceipts(rows, new Map(codeProbeIds.map((id) => [
          id, cachedSearchReceipt(searchReceipt(stored, id), stored.filter((row, index) =>
            row.probeId === id && visibilities[index] === "public").length),
        ])));
      }
    }
    const rows = await this.call(resource, run, units);
    const visibilities = rows.map((row) =>
      this.classifyVisibility(row.repo, row, { recordPublic: !isCachedVisibilityResult(row) }),
    );
    const hasNonPublic = visibilities.some((vis) => vis !== "public");
    const redactSearch = searchQueryRedactor(rawQueries);
    const cacheable = (!codeProbeIds || canCacheCodeSearch(rows)) && !rows.some(isCachedVisibilityResult) && rows.every((row) =>
      row.truncated !== true &&
      (this.cache.persistPrivateEvidence || hasPublicFlag(row) || this.options.repoIsPrivate?.(row.repo) === false) &&
      row.repo === redactSearch(row.repo, "repo") && (row.path === undefined || row.path === redactSearch(row.path, "path")) &&
      (row.probeId === undefined || row.probeId === redactSearch(row.probeId, "probeId")));
    if (visibilities.every((vis) => this.canPersistVisibility(vis)) && cacheable) {
      const value = codeProbeIds
        ? encodeCodeSearch(rows.map(({ raw: _raw, ...row }) => row), rows, codeProbeIds)
        : rows;
      await Effect.runPromise(this.cache.putSearch(key, { value, expiresAt: this.cache.now() + this.ttlMs },
        { resource, rawQueries, repoIsPrivate: hasNonPublic }));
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
    const allowCachedMetadata = operation !== "getRepoMetadata" || this.metadataTtlMs > 0;
    if (this.cache.privacyPolicy !== "disabled" && allowCachedMetadata && this.classifyVisibility(input.repo, input, { recordPublic: false }) !== "private") {
      const cached = await Effect.runPromise(this.cache.getValidator<T | CachedRepoEntry<T>>(key));
      if (cached) {
        const unwrapped = unwrapRepoEntry(cached.value);
        if (operation === "getRepoMetadata" && unwrapped.value && typeof unwrapped.value === "object" && "repo" in unwrapped.value && typeof unwrapped.value.repo === "string") {
          this.linkAlias(input.repo, unwrapped.value.repo);
        }
        const vis = operation === "getRepoMetadata"
          ? this.classifyVisibility(input.repo, unwrapped.value, { storedVisibility: unwrapped.visibility, recordPublic: false })
          : await this.resolveCachedVisibility(input.repo, unwrapped.value, unwrapped.visibility);
        if (this.canPersistVisibility(vis)) return markCachedVisibilityResult(unwrapped.value);
      }
    }
    let value: T;
    try {
      value = await this.call("core", run);
      this.options.signal?.throwIfAborted();
    } catch (error) {
      rethrowVisibilityAbort(error, this.options.signal);
      const observed = readObservedRepoVisibility(error);
      if (observed) {
        await this.applyObservedVisibility(input.repo, observed);
      } else if (operation === "getRepoMetadata") {
        this.downgradeToUnknown(input.repo);
      }
      throw error;
    }
    let currentValue = value;
    const authoritative = operation === "getRepoMetadata";
    const liveResult = !isCachedVisibilityResult(currentValue);
    const canonicalRepo = authoritative && currentValue && typeof currentValue === "object" && "repo" in currentValue && typeof currentValue.repo === "string"
      ? currentValue.repo
      : undefined;
    if (authoritative) this.linkAlias(input.repo, canonicalRepo);
    let vis = this.classifyVisibility(input.repo, currentValue, { authoritative: authoritative && liveResult, recordPublic: liveResult });
    if (canonicalRepo && canonicalRepo.toLowerCase() !== input.repo.toLowerCase()) {
      this.classifyVisibility(canonicalRepo, currentValue, { authoritative: liveResult, recordPublic: liveResult });
    }
    if (authoritative && liveResult && hasPrivateFlag(currentValue)) {
      await this.applyObservedVisibility(input.repo, { repo: input.repo, canonicalRepo, visibility: "private" });
    }
    const allowWrite = (!authoritative || this.metadataTtlMs > 0) && liveResult;
    if (allowWrite && this.cache.privacyPolicy !== "disabled" && cacheable(currentValue)) {
      if (!authoritative && !this.cache.persistPrivateEvidence && vis === "public") {
        const directlyConfirmed = hasPublicFlag(currentValue) || this.options.repoIsPrivate?.(input.repo) === false;
        if (!directlyConfirmed) {
          const liveCheck = await this[VERIFY_REPO_VISIBILITY_LIVE](input.repo);
          if (currentValue && typeof currentValue === "object") {
            currentValue = markObservedRepoVisibility(
              Object.isExtensible(currentValue) ? currentValue : { ...currentValue },
              liveCheck,
            );
          }
          vis = liveCheck.visibility === "public"
            ? "public"
            : liveCheck.visibility === "private" || liveCheck.visibility === "internal"
              ? "private"
              : "unknown";
        }
      }
      if (this.canPersistVisibility(vis)) {
        const stored: CachedRepoEntry<T> = { value: currentValue, visibility: vis };
        await Effect.runPromise(this.cache.putValidator(key, {
          value: stored, repo: input.repo, repoIsPrivate: vis !== "public", expiresAt: ttl === undefined ? undefined : this.cache.now() + ttl,
        }));
      }
    }
    return currentValue;
  }

  private async call<T>(resource: QuotaResource, run: () => Promise<T>, units = 1, signal = this.options.signal): Promise<T> {
    signal?.throwIfAborted();
    const underlyingQuota = (this.provider as { readonly quotaCoordinator?: unknown }).quotaCoordinator;
    if (underlyingQuota === this.quota) {
      return run();
    }
    const maxWaitUntil = Date.now() + this.maxWaitMs;
    const deadlineAt = runDeadlineOf(this)?.deadlineAt;
    let attempt = await Effect.runPromise(this.quota.tryReserveWithWait(resource, units));
    while (!attempt.allowed) {
      const readyAt = Date.now() + attempt.waitMs;
      if (readyAt > maxWaitUntil || (deadlineAt !== undefined && readyAt >= deadlineAt)) {
        throw new LocalQuotaRefusal(`Provider quota unavailable for ${resource} (${attempt.reason}).`, { retryAfterMs: attempt.waitMs });
      }
      await sleep(attempt.waitMs, undefined, { signal });
      signal?.throwIfAborted();
      attempt = await Effect.runPromise(this.quota.tryReserveWithWait(resource, units));
    }
    signal?.throwIfAborted();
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

function gitBlobSha(bytes: Uint8Array): string {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

function unwrapCachedFile(metadata: CachedFile["metadata"]): CachedFileMetadata {
  if (typeof metadata === "object" && metadata !== null && "file" in metadata && typeof metadata.file === "object" && metadata.file !== null) {
    return metadata;
  }
  return { file: metadata as Omit<FileEvidence, "content"> };
}

function unwrapRepoEntry<T>(entry: T | CachedRepoEntry<T>): CachedRepoEntry<T> {
  if (typeof entry === "object" && entry !== null && "value" in entry && "visibility" in entry) {
    return entry as CachedRepoEntry<T>;
  }
  return { value: entry as T };
}

function hasPrivateFlag(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  if (row.private === true || row.repoIsPrivate === true || row.visibility === "private" || row.visibility === "internal") return true;
  const raw = row.raw as { repository?: { private?: boolean; visibility?: string }; private?: boolean } | undefined;
  return raw?.private === true || raw?.repository?.private === true ||
    raw?.repository?.visibility === "private" || raw?.repository?.visibility === "internal";
}

function hasPublicFlag(value: unknown): boolean {
  if (hasPrivateFlag(value) || typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  if (row.visibility === "public" || row.private === false || row.repoIsPrivate === false) return true;
  const raw = row.raw as { repository?: { private?: boolean; visibility?: string }; private?: boolean } | undefined;
  return raw?.repository?.visibility === "public" || raw?.repository?.private === false || raw?.private === false;
}
