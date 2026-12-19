import { createHash } from "node:crypto";
import { Effect, Option } from "effect";
import { providerNotConfigured, ResearchError } from "../../core/errors.js";
import type { CacheStore } from "../../core/ports/CacheStore.js";
import type { QuotaCoordinator, QuotaResource, RateLimitHeaderUpdate } from "../../core/ports/QuotaCoordinator.js";
import { markCachedVisibilityResult } from "../../core/ports/ResearchRuntime.js";
import { GITHUB_PRIMARY_LIMIT_MESSAGE } from "../githubVisibility.js";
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
    const errorMessage = frame.status === 403 ? githubErrorMessage(frame) : "";
    const isSecondary = frame.status === 429
      || (frame.status >= 400 && frame.headers["retry-after"] !== undefined)
      || /secondary rate limit|abuse detection|temporarily throttled|too many requests/i.test(errorMessage);
    const update: RateLimitHeaderUpdate = isSecondary
      ? {
          ...baseUpdate,
          secondary: true,
          retryAfterMs: baseUpdate.retryAfterMs !== undefined && baseUpdate.retryAfterMs > 0
            ? baseUpdate.retryAfterMs
            : this.secondaryCooldownMs,
        }
      : baseUpdate;
    if (this.quota && (
      update.secondary === true || update.limit !== undefined || update.remaining !== undefined ||
      update.resetsAt !== undefined || update.retryAfterMs !== undefined
    )) {
      await Effect.runPromise(this.quota.updateFromHeaders(update));
    }
    if (isSecondary || (frame.status === 403 && (update.remaining === 0 || GITHUB_PRIMARY_LIMIT_MESSAGE.test(errorMessage)))) {
      throw new GhRateLimitError(update);
    }
    if (frame.status >= 200 && frame.status < 300 && result.exitCode !== 0) {
      throw new ResearchError("incomplete_results", "gh exited before completing the GitHub response.");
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
    options: {
      accept?: string;
      resource?: QuotaResource;
      isPublic: (item: Item) => boolean;
      normalize: (data: SearchResponse<Item>) => Result[];
    },
  ): Promise<Result[]> {
    const cache = this.cache?.privacyPolicy === "public-only" ? this.cache : undefined;
    const key = createHash("sha256")
      .update(JSON.stringify(["github-gh-search-v1", this.hostname, endpoint, query, count, options.accept]))
      .digest("hex");
    const cached = cache
      ? Option.getOrUndefined(await Effect.runPromise(Effect.option(cache.getSearch(key, { allowStale: true }))))
      : undefined;
    const stored = Array.isArray(cached?.value) ? cached.value as Result[] : undefined;
    if (cached && stored && cached.expiresAt > this.now().getTime()) {
      return stored.map((item) => markCachedVisibilityResult(item));
    }

    const args = ["--method", "GET", "-f", `q=${query}`, "-f", `per_page=${count}`];
    if (options.accept) args.push("-H", `Accept: ${options.accept}`);
    const etag = cached?.validators?.etag;
    const lastModified = cached?.validators?.lastModified;
    if (stored && etag) args.push("-H", `If-None-Match: ${etag}`);
    else if (stored && lastModified) args.push("-H", `If-Modified-Since: ${lastModified}`);

    const frame = await this.request(endpoint, args, options.resource ?? "search");
    const revalidated = frame.status === 304 && stored !== undefined && Boolean(etag || lastModified);
    const data = revalidated ? undefined : jsonResponse<SearchResponse<Item>>(frame);
    const results = data ? options.normalize(data) : stored!.map((item) => markCachedVisibilityResult(item));
    const searchResource = options.resource ?? "search";
    if (cache && (revalidated || data?.incomplete_results !== true && data?.items?.every(options.isPublic))) {
      await Effect.runPromise(Effect.option(cache.putSearch(key, {
        value: results,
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
      retryAfterMs: retrySeconds !== undefined ? retrySeconds * 1_000
        : Number.isFinite(retryDate) ? Math.max(0, retryDate - now) : undefined,
    };
  }
}

export interface SearchResponse<T> {
  items?: T[];
  incomplete_results?: boolean;
  total_count?: number;
}

export function requireSuccess(frame: HttpFrame): void {
  if (frame.status >= 200 && frame.status < 300) return;
  if (frame.status === 401 || frame.status === 404 || frame.status === 403) {
    throw new ResearchError("access_denied", `GitHub denied access (HTTP ${frame.status}).`, {
      recoverable: false,
      suggestedAction: "Check the requested repository and the authenticated caller's access.",
    });
  }
  throw new ResearchError("incomplete_results", `GitHub request failed (HTTP ${frame.status}).`);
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

function githubErrorMessage(frame: HttpFrame): string {
  if (!frame.body.length) return "";
  try {
    const data = decodeHttpBody(frame) as { message?: unknown } | undefined;
    return typeof data?.message === "string" ? data.message : "";
  } catch {
    return "";
  }
}
