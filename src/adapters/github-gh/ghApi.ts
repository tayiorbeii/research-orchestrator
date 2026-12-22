import { createHash } from "node:crypto";
import { Effect, Option } from "effect";
import { providerNotConfigured, ResearchError } from "../../core/errors.js";
import type { CacheStore } from "../../core/ports/CacheStore.js";
import type { QuotaCoordinator, QuotaResource, RateLimitHeaderUpdate } from "../../core/ports/QuotaCoordinator.js";
import { markCachedVisibilityResult } from "../../core/ports/ResearchRuntime.js";
import { GITHUB_RATE_LIMIT_MESSAGE, GITHUB_SECONDARY_LIMIT_MESSAGE, githubErrorMessage, repoVisibility } from "../githubVisibility.js";
import type { NormalizedSearchResult } from "../../core/ports/EvidenceProvider.js";
import type { SearchProbe } from "../../schemas/searchProbe.js";
import {
  attachSearchReceipts, cachedSearchReceipt, canCacheCodeSearch, decodeCodeSearch, encodeCodeSearch,
  MalformedCodeSearchResponse, markCodeSearchFailure, restrictSearchReceipt, safeSearchCount, searchReceipt,
} from "../../core/ports/searchCodeReceipt.js";
import { reserveWithWait, type QuotaWaitOptions } from "../quotaWait.js";
import { createGhRunner, GhRunnerError, type GhCommandRunner } from "./ghRunner.js";
import { decodeHttpBody, parseHttpFrame, type HttpFrame } from "./httpFrameParser.js";

export interface GhGitHubEvidenceProviderConfig {
  runner?: GhCommandRunner;
  cache?: CacheStore;
  quota?: QuotaCoordinator;
  quotaWait?: QuotaWaitOptions;
  hostname?: string;
  maxTreeRequests?: number;
  secondaryCooldownMs?: number;
  mutableRefTtlMs?: number;
  metadataTtlMs?: number;
  now?: () => Date;
}

const CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_SECONDARY_COOLDOWN_MS = 60_000;
const AUTH_HINT = "Check GitHub CLI installation and authentication for the configured host.";

export class GhRateLimitError extends ResearchError {
  readonly resetsAt?: number;
  readonly retryAfterMs?: number;

  constructor({ resetsAt, retryAfterMs }: RateLimitHeaderUpdate) {
    const timing = [
      retryAfterMs === undefined ? undefined : `Retry after ${retryAfterMs} ms.`,
      resetsAt === undefined ? undefined : `The quota resets at ${new Date(resetsAt).toISOString()}.`,
    ].filter(Boolean).join(" ");
    super("rate_limited", "GitHub request quota is unavailable.", {
      suggestedAction: timing || "Wait for the GitHub rate-limit window to reset.",
    });
    this.resetsAt = resetsAt;
    this.retryAfterMs = retryAfterMs;
  }

  override toJSON() {
    return { ...super.toJSON(), resetsAt: this.resetsAt, retryAfterMs: this.retryAfterMs };
  }
}

export class GhApi {
  readonly hostname: string;
  private readonly runner: GhCommandRunner;
  private readonly cache?: CacheStore;
  private readonly quota?: QuotaCoordinator;
  private readonly quotaWait?: QuotaWaitOptions;
  private readonly secondaryCooldownMs: number;
  private readonly now: () => Date;

  constructor(config: GhGitHubEvidenceProviderConfig) {
    this.hostname = config.hostname ?? "github.com";
    if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/i.test(this.hostname)) {
      throw new Error("Invalid GitHub hostname.");
    }
    this.runner = config.runner ?? createGhRunner();
    this.cache = config.cache;
    this.quota = config.quota;
    this.quotaWait = config.quotaWait;
    this.secondaryCooldownMs = config.secondaryCooldownMs ?? DEFAULT_SECONDARY_COOLDOWN_MS;
    this.now = config.now ?? (() => new Date());
  }

  get quotaCoordinator(): QuotaCoordinator | undefined {
    return this.quota;
  }

  nowMs(): number {
    return this.now().getTime();
  }

  async checkAuth(): Promise<void> {
    const options = { discardOutput: true, timeoutMs: 5_000 };
    const auth = await this.command(["auth", "status", "--hostname", this.hostname], options);
    if (auth.exitCode !== 0) throw providerNotConfigured("GitHub CLI", AUTH_HINT);
    const user = await this.command(["api", "--hostname", this.hostname, "/user"], options);
    if (user.exitCode !== 0) throw providerNotConfigured("GitHub CLI", AUTH_HINT);
  }

  private async command(args: string[], options?: Parameters<GhCommandRunner["run"]>[1]) {
    try {
      return await this.runner.run(args, options);
    } catch (error) {
      if (error instanceof GhRunnerError && error.reason === "launch") {
        throw providerNotConfigured("GitHub CLI", AUTH_HINT);
      }
      const message = error instanceof GhRunnerError ? error.message : "The gh command could not be completed.";
      throw new ResearchError("incomplete_results", message);
    }
  }

  async request(endpoint: string, args: string[] = [], resource: QuotaResource = "core"): Promise<HttpFrame> {
    const signal = this.quotaWait?.signal;
    signal?.throwIfAborted();
    const reservation = this.quota
      ? await reserveWithWait(this.quota, resource, 1, this.quotaWait, (snapshot) => new GhRateLimitError({
        ...snapshot,
        ...(snapshot.cooldownUntil !== undefined ? { retryAfterMs: Math.max(0, snapshot.cooldownUntil - this.nowMs()) } : {}),
      }))
      : undefined;
    if (signal?.aborted) {
      if (reservation) await Effect.runPromise(reservation.release());
      signal.throwIfAborted();
    }
    let result;
    try {
      const command = ["api", "--include", "--hostname", this.hostname, endpoint, ...args];
      result = signal ? await this.runner.run(command, { signal }) : await this.runner.run(command);
    } catch (error) {
      if (reservation && error instanceof GhRunnerError && error.beforeSpawn) {
        await Effect.runPromise(reservation.release());
      }
      signal?.throwIfAborted();
      if (error instanceof GhRunnerError && error.reason === "launch") {
        throw providerNotConfigured("GitHub CLI", AUTH_HINT);
      }
      const message = error instanceof GhRunnerError ? error.message : "The gh command could not be completed.";
      throw new ResearchError("incomplete_results", message);
    }
    let frame: HttpFrame;
    try {
      frame = parseHttpFrame(result.stdout);
    } catch {
      const diagnostic = result.stderrDiagnostic ? " gh produced a redacted diagnostic." : "";
      throw new ResearchError("incomplete_results", `gh did not return a valid GitHub response.${diagnostic}`);
    }
    const baseUpdate = this.rateLimitUpdate(frame, resource);
    const { update, limited } = githubRateLimitDecision(
      frame.status, frame.status === 403 ? frame.body.toString("utf8") : "", baseUpdate, this.nowMs(), this.secondaryCooldownMs,
      frame.headers["retry-after"] !== undefined,
    );
    if (this.quota && (
      update.secondary === true || update.limit !== undefined || update.remaining !== undefined ||
      update.resetsAt !== undefined || update.retryAfterMs !== undefined
    )) {
      await Effect.runPromise(this.quota.updateFromHeaders(update));
    }
    if (limited) {
      throw markCodeSearchFailure(new GhRateLimitError(update), frame.status, update);
    }
    if (frame.status >= 200 && frame.status < 300 && result.exitCode !== 0) {
      throw markCodeSearchFailure(new ResearchError("incomplete_results", "gh exited before completing the GitHub response."), frame.status);
    }
    return frame;
  }

  async json<T>(endpoint: string, args?: string[], resource?: QuotaResource): Promise<T> {
    return jsonResponse<T>(await this.request(endpoint, args, resource));
  }

  async search<Item, Result>(
    endpoint: string,
    query: string,
    count: number,
    options: { accept?: string; resource?: QuotaResource } & (
      { code: SearchProbe } |
      { code?: undefined; isPublic: (item: Item) => boolean; normalize: (data: SearchResponse<Item>) => Result[] }
    ),
  ): Promise<Result[]> {
    const cache = this.cache?.privacyPolicy === "public-only" ? this.cache : undefined;
    const code = options.code;
    const key = createHash("sha256")
      .update(JSON.stringify(["github-gh-search-v1", this.hostname, endpoint, query, count, options.accept,
        ...(code?.codeScope?.exactPath ? [code.codeScope.exactPath] : []),
      ]))
      .digest("hex");
    const cached = cache
      ? Option.getOrUndefined(await Effect.runPromise(Effect.option(cache.getSearch(key, { allowStale: true }))))
      : undefined;
    const stored = code ? decodeCodeSearch<Result>(cached?.value, [code.id])
      : Array.isArray(cached?.value) ? cached.value as Result[] : undefined;
    const replay = (rows: Result[], revalidated: boolean): Result[] => {
      if (!code) return rows.map((item) => markCachedVisibilityResult(item));
      const hits = rows as NormalizedSearchResult[];
      const exact = hits.filter(({ path }) => !code.codeScope?.exactPath || path === code.codeScope.exactPath);
      const publicHits = exact.filter(({ visibility }) => visibility === "public");
      const kept = (code.codeScope ? publicHits : exact).map((item) => markCachedVisibilityResult(item));
      const previous = searchReceipt(rows, code.id);
      const receipt = cachedSearchReceipt(previous, publicHits.length, revalidated);
      // Cache sanitization can alter stored paths. An altered row cannot
      // establish exact equality or turn replay into a confirmed empty.
      if (hits.length !== exact.length) {
        delete receipt.complete;
        delete receipt.exactMismatch;
      }
      return attachSearchReceipts(kept, new Map([[code.id,
        publicHits.length === exact.length ? receipt : restrictSearchReceipt(receipt, publicHits.length),
      ]])) as Result[];
    };
    if (cached && stored && cached.expiresAt > this.now().getTime()) return replay(stored, false);

    const args = ["--method", "GET", "-f", `q=${query}`, "-f", `per_page=${count}`];
    if (options.accept) args.push("-H", `Accept: ${options.accept}`);
    const etag = cached?.validators?.etag;
    const lastModified = cached?.validators?.lastModified;
    if (stored && etag) args.push("-H", `If-None-Match: ${etag}`);
    else if (stored && lastModified) args.push("-H", `If-Modified-Since: ${lastModified}`);

    const frame = await this.request(endpoint, args, options.resource ?? "search");
    const revalidated = frame.status === 304 && stored !== undefined && Boolean(etag || lastModified);
    let results: Result[];
    let cacheable: boolean;
    if (revalidated) {
      results = replay(stored, true);
      cacheable = !code || canCacheCodeSearch(results);
    } else if (options.code) {
      results = parseCodeSearch(frame, options.code) as Result[];
      cacheable = canCacheCodeSearch(results);
    } else {
      const data = jsonResponse<SearchResponse<Item>>(frame);
      results = options.normalize(data);
      cacheable = data.incomplete_results !== true && data.items?.every(options.isPublic) === true;
    }
    const searchResource = options.resource ?? "search";
    if (cache && cacheable) {
      await Effect.runPromise(Effect.option(cache.putSearch(key, {
        value: code ? encodeCodeSearch(results, results, [code.id]) : results,
        expiresAt: this.now().getTime() + CACHE_TTL_MS,
        validators: {
          etag: frame.headers.etag ?? (revalidated ? etag : undefined),
          lastModified: frame.headers["last-modified"] ?? (revalidated ? lastModified : undefined),
        },
      }, { resource: searchResource, rawQueries: [query], repoIsPrivate: false })));
    }
    return results;
  }

  private rateLimitUpdate(frame: HttpFrame, resource: QuotaResource): RateLimitHeaderUpdate {
    const headers = frame.headers;
    const reported = headers["x-ratelimit-resource"];
    const now = this.now().getTime();
    const reset = nonNegative(headers["x-ratelimit-reset"]);
    const retry = headers["retry-after"];
    const retrySeconds = nonNegative(retry);
    const retryDate = retry === undefined ? NaN : Date.parse(retry);
    return {
      resource: reported === "core" || reported === "search" || reported === "code_search" || reported === "graphql"
        ? reported : resource,
      limit: nonNegative(headers["x-ratelimit-limit"]),
      remaining: nonNegative(headers["x-ratelimit-remaining"]),
      resetsAt: reset !== undefined && reset <= 8.64e12 ? reset * 1_000 : undefined,
      retryAfterMs: retrySeconds !== undefined && safeSearchCount(retrySeconds * 1_000) ? retrySeconds * 1_000
        : Number.isFinite(retryDate) ? Math.max(0, retryDate - now) : undefined,
    };
  }
}

export interface SearchResponse<T> {
  items?: T[];
  incomplete_results?: boolean;
  total_count?: number;
}

export function requireSuccess(frame: Pick<HttpFrame, "status">): void {
  if (frame.status >= 200 && frame.status < 300) return;
  if (frame.status === 401 || frame.status === 404 || frame.status === 403) {
    throw markCodeSearchFailure(new ResearchError("access_denied", `GitHub denied access (HTTP ${frame.status}).`, {
      recoverable: false,
      suggestedAction: "Check the requested repository and the authenticated caller's access.",
    }), frame.status);
  }
  throw markCodeSearchFailure(new ResearchError("incomplete_results", `GitHub request failed (HTTP ${frame.status}).`), frame.status);
}

export function jsonResponse<T>(frame: HttpFrame): T {
  requireSuccess(frame);
  try {
    const value = decodeHttpBody(frame);
    if (value && typeof value === "object" && !Buffer.isBuffer(value)) return value as T;
  } catch {
    // The JSON parser may include response text in its error.
  }
  throw new ResearchError("incomplete_results", "GitHub did not return the expected JSON response.");
}

export function repositoryPath(repo: string): string {
  const [owner, name, extra] = repo.split("/");
  if (!owner || !/^[\w-]+$/.test(owner) || !name || !/^[\w.-]+$/.test(name) || /^\.{1,2}$/.test(name) || extra !== undefined) {
    throw new ResearchError("access_denied", "The GitHub repository must use owner/name syntax.");
  }
  return `/repos/${owner}/${name}`;
}

export function limitResults(value: number | undefined, fallback: number, cap = 1_000): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(0, Math.min(cap, Math.trunc(value)));
}

function nonNegative(value?: string): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

export function githubRateLimitDecision(
  status: number, body: string, base: RateLimitHeaderUpdate, now: number, cooldownMs: number, hasRetryAfter: boolean,
): { update: RateLimitHeaderUpdate; limited: boolean } {
  const message = status === 403 ? githubErrorMessage(body) : "";
  const secondary = status === 429 || (status >= 400 && hasRetryAfter) || GITHUB_SECONDARY_LIMIT_MESSAGE.test(message);
  const primary = status === 403 && (base.remaining === 0 || GITHUB_RATE_LIMIT_MESSAGE.test(message));
  const validReset = base.resetsAt !== undefined && base.resetsAt > now;
  const needsCooldown = secondary || ((primary || base.remaining === 0) && !validReset);
  const update = needsCooldown ? {
    ...base,
    ...(primary && !secondary ? { remaining: 0 } : { secondary: true }),
    retryAfterMs: base.retryAfterMs && base.retryAfterMs > 0 ? base.retryAfterMs : cooldownMs,
  } : primary ? { ...base, remaining: 0 } : base;
  return { update, limited: secondary || primary };
}

export function parseCodeSearch(
  frame: Pick<HttpFrame, "status" | "body">, probe: SearchProbe,
): NormalizedSearchResult[] {
  const { status } = frame;
  if (status < 200 || status >= 300) requireSuccess(frame);
  const malformed = () => new MalformedCodeSearchResponse(status);
  if (status !== 200) throw malformed();
  let value: unknown;
  try {
    value = JSON.parse(frame.body.toString("utf8"));
  } catch {
    throw malformed();
  }
  if (!isObject(value) || !Array.isArray(value.items) || !safeSearchCount(value.total_count)
    || value.total_count < value.items.length || typeof value.incomplete_results !== "boolean") throw malformed();
  const complete = !value.incomplete_results && value.total_count === value.items.length;
  const results: NormalizedSearchResult[] = [];
  let visibilityLimited = false;
  for (const item of value.items) {
    if (!isObject(item) || !isObject(item.repository) || typeof item.repository.full_name !== "string"
      || !/^[\w-]+\/[\w.-]+$/.test(item.repository.full_name) || typeof item.path !== "string"
      || item.path.length === 0 || /[\p{Cc}]/u.test(item.path)
      || (item.repository.private !== undefined && typeof item.repository.private !== "boolean")
      || (item.repository.visibility !== undefined && typeof item.repository.visibility !== "string")) throw malformed();
    const visibility = repoVisibility({
      private: item.repository.private as boolean | undefined,
      visibility: item.repository.visibility as string | undefined,
    });
    if (visibility !== "public") {
      visibilityLimited = true;
      // Raw capability callers retain the authenticated view they requested.
      if (probe.codeScope) continue;
    }
    if (probe.codeScope?.exactPath !== undefined && item.path !== probe.codeScope.exactPath) continue;
    const fragments = new Set(Array.isArray(item.text_matches) ? item.text_matches.flatMap((match) =>
      isObject(match) && typeof match.fragment === "string" && match.fragment &&
      (match.property === undefined || match.property === "content") ? [match.fragment] : [],
    ) : []);
    results.push({
      repo: item.repository.full_name, path: item.path, probeId: probe.id, truncated: !complete,
      ...(fragments.size ? { snippet: [...fragments].join("\n…\n") } : {}),
      ...(visibility ? { visibility } : {}),
    });
  }
  const publicLeadCount = results.filter(({ visibility }) => visibility === "public").length;
  return attachSearchReceipts(results, new Map([[probe.id, {
    httpStatus: status, requestCount: 1, complete, publicLeadCount,
    ...(visibilityLimited ? { visibilityLimited } : {
      rawCount: value.items.length,
      // Unseen results may include nonpublic matches.
      ...(value.items.length === value.total_count ? { totalCount: value.total_count } : {}),
      ...(probe.codeScope?.exactPath && value.items.length > 0 && results.length === 0 ? { exactMismatch: true } : {}),
    }),
  }]]));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
