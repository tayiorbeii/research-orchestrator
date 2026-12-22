import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { codeSearchFailureReceipt, searchReceipt } from "../src/core/ports/searchCodeReceipt.js";
import { compileProbes } from "../src/core/brief/compileProbes.js";
import { draftBriefFromGoal } from "../src/core/brief/draftBriefFromGoal.js";
import { DEFAULT_BUDGET_LEDGER_LIMITS } from "../src/schemas/searchProbeV2.js";
import { GitHubEvidenceProvider } from "../src/adapters/GitHubEvidenceProvider.js";
import {
  createGhRunner,
  decodeHttpBody,
  GhGitHubEvidenceProvider,
  GhRunnerError,
  makeGhEvidenceProviderLayer,
  parseHttpFrame,
  sliceFile,
  type GhCommandResult,
  type GhCommandRunner,
} from "../src/adapters/github-gh/index.js";
import {
  CachedEvidenceProvider,
  openResearchDb,
  SqliteCacheStore,
  SqliteQuotaCoordinator,
} from "../src/adapters/sqlite-store/index.js";
import type { CacheStore, SearchCacheEntry } from "../src/core/ports/CacheStore.js";
import { EvidenceProviderPort } from "../src/core/ports/EvidenceProvider.js";
import type { QuotaCoordinator, QuotaResource, RateLimitHeaderUpdate } from "../src/core/ports/QuotaCoordinator.js";
import { isCachedVisibilityResult, readObservedRepoVisibility, trackRepoVisibility, verifyLiveRepoVisibility } from "../src/core/ports/ResearchRuntime.js";
import type { SearchProbe } from "../src/schemas/index.js";

const REPO = "sample/project";
const COMMIT = "a".repeat(40);
const TREE = "b".repeat(40);
const BLOB = "c".repeat(40);
const ROOT = `/repos/${REPO}`;
const RAW = "Accept: application/vnd.github.raw+json";
const NOT_MODIFIED: GhCommandResult = {
  exitCode: 1,
  stdout: Buffer.from([
    "HTTP/2.0 304 Not Modified",
    'Etag: "sample-validator"',
    "Last-Modified: Wed, 11 Nov 2026 06:04:35 GMT",
    "X-Ratelimit-Remaining: 19",
    "X-Ratelimit-Resource: code_search",
    "", "",
  ].join("\r\n")),
};

function frame(
  body: Buffer | string,
  headers: Record<string, string> = {},
  status = "200 OK",
  exitCode = 0,
): GhCommandResult {
  const header = ["HTTP/2.0 " + status, ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`), "", ""];
  return { stdout: Buffer.concat([Buffer.from(header.join("\r\n")), Buffer.from(body)]), exitCode };
}

function json(data: unknown, headers: Record<string, string> = {}, status?: string, exitCode?: number): GhCommandResult {
  return frame(JSON.stringify(data), { "Content-Type": "application/json; charset=utf-8", ...headers }, status, exitCode);
}

function fixture(...responses: Array<GhCommandResult | ((args: readonly string[]) => GhCommandResult)>) {
  const run = vi.fn<GhCommandRunner["run"]>(async (args) => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected gh command in fixture.");
    return typeof response === "function" ? response(args) : response;
  });
  return { runner: { run }, run, endpoints: () => run.mock.calls.map(([args]) => args[4]) };
}

function probe(id: string, query: string): SearchProbe {
  return { id, query, kind: "high_precision", rationale: "", expectedSignals: [] };
}

function makeQuota(allowed = true) {
  const release = vi.fn(() => Effect.void);
  const reserve = vi.fn((resource: QuotaResource, units: number) => Effect.succeed(allowed ? { resource, units, release } : undefined));
  const updateFromHeaders = vi.fn((_update: RateLimitHeaderUpdate) => Effect.void);
  const quota: QuotaCoordinator = {
    reserve, updateFromHeaders, snapshot: (resource) => Effect.succeed({ resource, remaining: 0, resetsAt: 120_000 }),
  };
  return { quota, reserve, updateFromHeaders, release };
}

function makeCache() {
  const entries = new Map<string, SearchCacheEntry>();
  const cache: CacheStore = {
    privacyPolicy: "public-only",
    getSearch: vi.fn((key: string) => Effect.succeed(entries.get(key))),
    putSearch: vi.fn((key: string, entry: SearchCacheEntry) => Effect.sync(() => { entries.set(key, entry); })),
    getPublicBlob: () => Effect.succeed(undefined), putPublicBlob: () => Effect.void, clear: () => Effect.void,
  };
  return { cache, entries };
}

describe("gh HTTP frames", () => {
  it("decodes GitHub's mixed-case JSON headers and drops credential-bearing headers", () => {
    const response = json({ ok: true }, {
      Etag: 'W/"sample-etag"', "Set-Cookie": "session=discarded", "X-Ratelimit-Limit": "10",
      "X-Ratelimit-Remaining": "7", "X-Ratelimit-Used": "3", "X-Ratelimit-Reset": "120",
      "X-Ratelimit-Resource": "code_search", "RETRY-AFTER": "2", "Content-Length": "11",
      Link: '<https://example.com/page/2>; rel="next"',
    });
    const parsed = parseHttpFrame(response.stdout);
    expect(parsed).toMatchObject({
      status: 200, statusText: "OK",
      headers: {
        etag: 'W/"sample-etag"', "x-ratelimit-limit": "10", "x-ratelimit-remaining": "7",
        "x-ratelimit-used": "3", "x-ratelimit-reset": "120", "x-ratelimit-resource": "code_search",
        "retry-after": "2", "content-length": "11", link: '<https://example.com/page/2>; rel="next"',
      },
    });
    expect(parsed.headers).not.toHaveProperty("set-cookie");
    expect(decodeHttpBody(parsed)).toEqual({ ok: true });
  });

  it("walks 100 and redirect frames while preserving arbitrary final body bytes", () => {
    const raw = Buffer.concat([Buffer.from("HTTP/2.0 200 OK\n\n"), Buffer.from([0, 255, 13, 10])]);
    const final = frame(raw, { "Content-Type": "application/octet-stream" });
    const parsed = parseHttpFrame(Buffer.concat([
      Buffer.from("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 302 Found\nLocation: /other\n\n"),
      final.stdout,
    ]));
    expect(parsed.status).toBe(200);
    expect(decodeHttpBody(parsed)).toEqual(raw);
    const redirect = parseHttpFrame(Buffer.from("HTTP/1.1 302 Found\nLocation: /other\n\n"));
    expect(redirect).toMatchObject({ status: 302, headers: { location: "/other" } });
  });

  it("parses gh 2.100.0's CRLF-framed, exit-1 304 without a body", () => {
    expect(NOT_MODIFIED.exitCode).toBe(1);
    expect(NOT_MODIFIED.stdout.subarray(-4).toString()).toBe("\r\n\r\n");
    const parsed = parseHttpFrame(NOT_MODIFIED.stdout);
    expect(parsed).toMatchObject({
      status: 304, statusText: "Not Modified", body: Buffer.alloc(0),
      headers: { etag: '"sample-validator"', "last-modified": "Wed, 11 Nov 2026 06:04:35 GMT" },
    });
    expect(decodeHttpBody(parsed)).toBeUndefined();
  });

  it("decodes SHA media types and leaves other text and raw media types as bytes", () => {
    const body = COMMIT + "\n";
    expect(decodeHttpBody(parseHttpFrame(frame(body, { "Content-Type": "application/vnd.github.sha" }).stdout))).toBe(COMMIT);
    expect(decodeHttpBody(parseHttpFrame(frame(body, { "Content-Type": "text/plain" }).stdout))).toEqual(Buffer.from(body));
    expect(decodeHttpBody(parseHttpFrame(frame("invalid json", { "Content-Type": "application/vnd.github.raw+json" }).stdout)))
      .toEqual(Buffer.from("invalid json"));
    expect(() => parseHttpFrame(Buffer.from("HTTP/2.0 200 OK\r\nContent-Type: application/json"))).toThrow("invalid HTTP");
  });
});

describe("gh process runner", () => {
  it("rejects credential-revealing arguments before spawning", async () => {
    const runner = createGhRunner();
    for (const args of [["api", "--verbose"], ["api", "--verbose=true"], ["auth", "token"], ["auth", "status", "--show-token"], ["auth", "status", "-t"], ["auth", "status", "-at"]]) {
      await expect(runner.run(args)).rejects.toMatchObject({ reason: "disallowed" });
    }
  });

  it("collects more than 1 MiB, enforces caps, redacts stderr, handles cancellation, and discards auth output", async () => {
    const directory = mkdtempSync(join(tmpdir(), "github-gh-runner-"));
    try {
      writeFileSync(join(directory, "gh"), [
        "#!/bin/sh",
        'case "$1" in',
        "  large) dd if=/dev/zero bs=1048576 count=2 2>/dev/null ;;",
        "  flood) dd if=/dev/zero bs=1048576 count=1 >&2 2>/dev/null ;;",
        "  fail) printf 'account sample-login echoed query sample-query and sample-secret' >&2; exit 1 ;;",
        "  discard) printf 'account sample-login'; printf 'account sample-login' >&2 ;;",
        "  slow) exec sleep 30 ;;",
        "  grandchild) (sleep 30) & exec sleep 30 ;;",
        "esac", "",
      ].join("\n"), { mode: 0o755 });
      vi.stubEnv("PATH", directory + ":" + process.env.PATH);
      const runner = createGhRunner({ timeoutMs: 2_000, killGraceMs: 20 });
      const large = await runner.run(["large"]);
      expect(large.stdout.length).toBe(2 * 1024 * 1024);
      await expect(createGhRunner({ maxStdoutBytes: 1_500_000 }).run(["large"])).rejects.toMatchObject({ reason: "stdout_limit" });
      await expect(runner.run(["flood"])).resolves.toMatchObject({ stderrDiagnostic: "gh stderr exceeded the diagnostic limit." });
      await expect(runner.run(["fail"])).resolves.toEqual({
        exitCode: 1, stdout: Buffer.alloc(0), stderrDiagnostic: "gh reported a diagnostic (details redacted).",
      });
      await expect(runner.run(["discard"], { discardOutput: true })).resolves.toEqual({
        exitCode: 0, stdout: Buffer.alloc(0), stderrDiagnostic: undefined,
      });
      await expect(runner.run(["slow"], { timeoutMs: 20 })).rejects.toMatchObject({ reason: "timeout" });
      const started = Date.now();
      await expect(runner.run(["grandchild"], { timeoutMs: 20 })).rejects.toMatchObject({ reason: "timeout" });
      expect(Date.now() - started).toBeLessThan(2_000);
      const controller = new AbortController();
      const running = runner.run(["slow"], { signal: controller.signal });
      controller.abort();
      await expect(running).rejects.toMatchObject({ reason: "aborted" });
      await expect(runner.run(["slow"], { signal: controller.signal })).rejects.toMatchObject({ reason: "aborted" });
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("provider auth, search, cache, and quota", () => {
  it("checks CLI auth and /user using exit codes only", async () => {
    const ok = { exitCode: 0, stdout: Buffer.alloc(0) };
    const { runner, run } = fixture(ok, ok);
    await new GhGitHubEvidenceProvider({ runner, hostname: "github.example.com" }).checkAuth();
    expect(run.mock.calls).toEqual([
      [["auth", "status", "--hostname", "github.example.com"], { discardOutput: true, timeoutMs: 5_000 }],
      [["api", "--hostname", "github.example.com", "/user"], { discardOutput: true, timeoutMs: 5_000 }],
    ]);
    const fail = fixture(ok, { ...ok, exitCode: 1 });
    await expect(new GhGitHubEvidenceProvider({ runner: fail.runner }).checkAuth()).rejects.toMatchObject({ code: "provider_not_configured" });
  });

  it("passes through global and qualified probes, normalizes fragments, and accounts for each request", async () => {
    const response = (repositories: string[]) => json({
      total_count: 31, incomplete_results: false,
      items: repositories.map((full_name) => ({
        repository: { full_name }, path: "src/file.ts",
        text_matches: [
          { property: "path", fragment: "src/file.ts" },
          { property: "content", fragment: "first match\nsecond line" },
          { property: "content", fragment: "another match" },
        ],
      })),
    }, {
      "Content-Type": "application/json", "X-Ratelimit-Limit": "10", "X-Ratelimit-Remaining": "9",
      "X-Ratelimit-Reset": "120", "X-Ratelimit-Resource": "code_search",
    });
    const { runner, run } = fixture(response(["sample/one", "elsewhere/two"]), response([REPO]));
    const { quota, reserve, release, updateFromHeaders } = makeQuota();
    const provider = new GhGitHubEvidenceProvider({ runner, quota });
    const qualified = '"needle phrase" language:TypeScript path:src filename:file.ts extension:ts repo:sample/project org:sample';
    const results = await provider.searchCode([
      probe("global", "needle"),
      { ...probe("ignore", "irrelevant"), kind: "repo_search" },
      probe("qualified", qualified),
    ]);
    expect(run.mock.calls.map(([args]) => args)).toEqual(["needle", qualified].map((query) => [
      "api", "--include", "--hostname", "github.com", "search/code", "--method", "GET",
      "-f", `q=${query}`, "-f", "per_page=30", "-H", "Accept: application/vnd.github.text-match+json",
    ]));
    expect(results.map(({ repo, probeId }) => [repo, probeId])).toEqual([
      ["sample/one", "global"], ["elsewhere/two", "global"], [REPO, "qualified"],
    ]);
    expect(results[0]).toMatchObject({ path: "src/file.ts", snippet: "first match\nsecond line\n…\nanother match", truncated: true });
    expect(results[0]).not.toHaveProperty("line");
    expect(reserve.mock.calls).toEqual([["code_search", 1], ["code_search", 1]]);
    expect(release).not.toHaveBeenCalled();
    expect(updateFromHeaders).toHaveBeenCalledWith({
      resource: "code_search", limit: 10, remaining: 9, resetsAt: 120_000, retryAfterMs: undefined,
    });
  });

  it("releases quota reservations only for pre-spawn failures", async () => {
    const { quota, release } = makeQuota();
    const runner: GhCommandRunner = {
      run: vi.fn(async () => {
        throw new GhRunnerError("launch", "missing binary", true);
      }),
    };
    await expect(new GhGitHubEvidenceProvider({ runner, quota }).searchCode([probe("id", "needle")]))
      .rejects.toMatchObject({ code: "provider_not_configured" });
    expect(release).toHaveBeenCalledOnce();
  });

  it("reuses fresh public search records and revalidates an expired entry on exit-1 304", async () => {
    const { cache, entries } = makeCache();
    const { runner, run } = fixture(json({
      total_count: 1, incomplete_results: false,
      items: [{ repository: { full_name: REPO, private: false }, path: "src/index.ts" }],
    }, { Etag: 'W/"sample-validator"' }), NOT_MODIFIED);
    const { quota, reserve, updateFromHeaders } = makeQuota();
    let now = 0;
    const provider = new GhGitHubEvidenceProvider({ runner, cache, quota, now: () => new Date(now) });
    const live = await provider.searchCode([probe("first", "needle")]);
    expect(live).toMatchObject([{ probeId: "first" }]);
    expect(searchReceipt(live, "first")).toMatchObject({ httpStatus: 200, requestCount: 1, complete: true });
    const fresh = await provider.searchCode([probe("second", "needle")]);
    expect(fresh).toMatchObject([{ probeId: "second" }]);
    expect(searchReceipt(fresh, "second")).toMatchObject({ sourceHttpStatus: 200, cache: "fresh", requestCount: 0, complete: true });
    expect(searchReceipt(fresh, "second")).not.toHaveProperty("httpStatus");
    expect(run).toHaveBeenCalledTimes(1);
    now = 300_001;
    const revalidated = await provider.searchCode([probe("third", "needle")]);
    expect(revalidated).toMatchObject([{ probeId: "third", path: "src/index.ts" }]);
    expect(searchReceipt(revalidated, "third")).toMatchObject({ httpStatus: 304, sourceHttpStatus: 200, cache: "revalidated", requestCount: 1, complete: true });
    expect(run.mock.calls[1]?.[0]).toContain('If-None-Match: W/"sample-validator"');
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(updateFromHeaders).toHaveBeenCalledWith(expect.objectContaining({ resource: "code_search", remaining: 19 }));
    expect([...entries.keys()][0]).toMatch(/^[a-f0-9]{64}$/);
    expect([...entries.values()][0]).toMatchObject({ expiresAt: 600_001, validators: { etag: '"sample-validator"' } });
  });

  it("normalizes repo and issue search and leaves nonpublic results out of the cache", async () => {
    const { cache, entries } = makeCache();
    const issue = {
      repository_url: `https://api.github.example.com/api/v3${ROOT}`,
      number: 3, title: "Question", body: null, state: "open", html_url: "https://github.example.com/sample/project/issues/3",
      created_at: "2026-01-01", updated_at: "2026-01-02",
    };
    const { runner, run, endpoints } = fixture(
      json({ items: [{ full_name: REPO, private: true, description: "Example repository", stargazers_count: 12 }] }),
      json({ items: [issue, { ...issue, pull_request: {} }] }),
      json(issue),
    );
    const provider = new GhGitHubEvidenceProvider({ runner, cache, hostname: "github.example.com" });
    expect(await provider.searchRepos({ query: "org:sample", language: "C++", maxResults: 8 })).toMatchObject([{ repo: REPO, stars: 12 }]);
    expect(run.mock.calls[0]?.[0]).toContain("q=org:sample language:C++");
    expect(await provider.searchIssues({ query: "question", maxResults: 5 })).toMatchObject([{ repo: REPO, number: 3, body: "" }]);
    expect(await provider.getIssue({ repo: REPO, number: 3 })).toMatchObject({ repo: REPO, number: 3 });
    expect(endpoints()).toEqual(["search/repositories", "search/issues", `${ROOT}/issues/3`]);
    expect(entries.size).toBe(0);
  });

  it.each(["401 Unauthorized", "403 Forbidden", "404 Not Found"])("maps %s to sanitized access errors", async (status) => {
    const { runner } = fixture(json({ message: "sensitive server text" }, {}, status, 1));
    await expect(new GhGitHubEvidenceProvider({ runner }).searchCode([probe("id", "sensitive query")]))
      .rejects.toMatchObject({ code: "access_denied", recoverable: false, message: `GitHub denied access (HTTP ${status.slice(0, 3)}).` });
  });

  it.each([
    ["403 Forbidden", { "X-Ratelimit-Remaining": "0" }, undefined],
    ["429 Too Many Requests", { "Retry-After": "8" }, 8_000],
    ["403 Forbidden", { "Retry-After": "Thu, 01 Jan 1970 00:00:09 GMT" }, 8_000],
  ] as const)("maps quota responses for %s with structured reset and retry values", async (status, headers, retryAfterMs) => {
    const { runner } = fixture(json({}, { ...headers, "X-Ratelimit-Reset": "120" }, status, 1));
    const { quota, release } = makeQuota();
    await expect(new GhGitHubEvidenceProvider({ runner, quota, now: () => new Date(1_000) }).searchCode([probe("id", "needle")]))
      .rejects.toMatchObject({ code: "rate_limited", resetsAt: 120_000, retryAfterMs });
    expect(release).not.toHaveBeenCalled();
  });

  it("classifies secondary 403 bodies and headerless 429 responses with bounded fallback cooldowns", async () => {
    const { runner } = fixture(
      json({ message: "You have exceeded a secondary rate limit." }, { "X-Ratelimit-Remaining": "9", "X-Ratelimit-Reset": "3600" }, "403 Forbidden", 1),
      json({ message: "Too many requests" }, {}, "429 Too Many Requests", 1),
    );
    const { quota, updateFromHeaders } = makeQuota();
    const provider = new GhGitHubEvidenceProvider({ runner, quota, secondaryCooldownMs: 45_000, now: () => new Date(1_000) });
    await expect(provider.searchCode([probe("sec-403", "needle")]))
      .rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 45_000 });
    await expect(provider.searchCode([probe("sec-429", "needle2")]))
      .rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 45_000 });
    expect(updateFromHeaders).toHaveBeenNthCalledWith(1, expect.objectContaining({ secondary: true, retryAfterMs: 45_000, remaining: 9 }));
    expect(updateFromHeaders).toHaveBeenNthCalledWith(2, expect.objectContaining({ secondary: true, retryAfterMs: 45_000 }));
  });

  it.each(["gh", "REST"] as const)("classifies a plain-text secondary-rate-limit 403 in %s", async (adapter) => {
    const body = "You have exceeded a secondary rate limit.";
    const provider = adapter === "gh"
      ? new GhGitHubEvidenceProvider({ runner: fixture(frame(body, { "Content-Type": "text/plain" }, "403 Forbidden", 1)).runner })
      : new GitHubEvidenceProvider({ fetchImpl: vi.fn().mockResolvedValue(new Response(body, { status: 403 })) });
    await expect(provider.getRepoMetadata({ repo: REPO })).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("enforces SQLite sliding window, public-only privacy, query redaction, and stale ETag revalidation end to end", async () => {
    const root = mkdtempSync(join(tmpdir(), "github-gh-sqlite-"));
    const handle = openResearchDb({ rootDir: root });
    try {
      let now = 1_800_000_000_000;
      const cache = new SqliteCacheStore(handle, { now: () => now });
      const quota = new SqliteQuotaCoordinator(handle, { now: () => now });
      const secretPhrase = "ultra secret phrase";
      const qualified = `"${secretPhrase}" repo:${REPO}`;
      const etag = `"tag-${secretPhrase}"`;

      const { runner } = fixture(
        // 1. Private search hit: must never reach SQLite
        json({ total_count: 1, incomplete_results: false, items: [{ repository: { full_name: "private/repo", private: true }, path: "secret.ts" }] }),
        // 2. Public qualified search hit echoing secret phrase in fragment & ETag
        json({
          total_count: 1, incomplete_results: false,
          items: [{
            repository: { full_name: REPO, private: false }, path: "src/index.ts",
            text_matches: [{ property: "content", fragment: `contains ${secretPhrase}` }],
          }],
        }, { Etag: etag }),
        // 3. Revalidation after 300s via exit-1 304
        { ...NOT_MODIFIED, stdout: Buffer.from(`HTTP/2.0 304 Not Modified\r\nEtag: ${etag}\r\n\r\n`) },
        // 4..12. Remaining 9 uncached headerless code searches succeed (1+9=10 in window); next blocks
        ...Array.from({ length: 10 }, (_, idx) => json({
          total_count: 1, incomplete_results: false,
          items: [{ repository: { full_name: REPO, private: false }, path: `src/f${idx}.ts` }],
        })),
      );

      const provider = new GhGitHubEvidenceProvider({ runner, cache, quota, now: () => new Date(now) });
      const wrapped = new CachedEvidenceProvider(provider, cache, quota);

      const privateHits = await wrapped.searchCode([probe("priv", "private-needle")]);
      expect(privateHits[0]).toMatchObject({ repo: "private/repo", visibility: "private" });
      expect(handle.db.prepare("SELECT * FROM search_cache").all()).toHaveLength(0);

      const pubHits = await wrapped.searchCode([probe("pub", qualified)]);
      expect(pubHits[0]).toMatchObject({ repo: REPO, visibility: "public" });
      handle.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      expect(readFileSync(handle.dbPath).includes(secretPhrase)).toBe(false);

      now += 300_001;
      // Direct GhGitHubEvidenceProvider revalidates stale entry using preserved ETag and charges only 1 unit
      const revalidated = await provider.searchCode([probe("pub", qualified)]);
      expect(revalidated[0]).toMatchObject({ repo: REPO, path: "src/index.ts" });

      // Total dispatched in the current 60s window: 1 (304) + 9 = 10 out of 10-per-minute window
      for (let i = 0; i < 9; i += 1) {
        await wrapped.searchCode([probe(`q-${i}`, `term-${i}`)]);
      }
      await expect(wrapped.searchCode([probe("q-overflow", "overflow-term")]))
        .rejects.toMatchObject({ code: "rate_limited" });
    } finally {
      handle.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("honors denied reservations before starting gh", async () => {
    const { runner, run } = fixture();
    const { quota } = makeQuota(false);
    await expect(new GhGitHubEvidenceProvider({ runner, quota }).getRepoMetadata({ repo: REPO }))
      .rejects.toMatchObject({ code: "rate_limited", resetsAt: 120_000 });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("commit-pinned trees and files", () => {
  it("memoizes default branch and concurrent revision lookups and reads a normal pinned tree", async () => {
    const { runner, endpoints, run } = fixture(
      json({ full_name: REPO, owner: { login: "sample" }, name: "project", default_branch: "release/main" }),
      frame(COMMIT + "\n", { "Content-Type": "application/vnd.github.sha" }),
      json({ tree: [{ path: "src/index.ts", type: "blob", sha: BLOB, size: 19 }], truncated: false }),
    );
    const provider = new GhGitHubEvidenceProvider({ runner });
    const [head, pinned] = await Promise.all([
      provider.resolveRevision({ repo: REPO, ref: "HEAD" }), provider.resolveRevision({ repo: REPO, ref: "release/main" }),
    ]);
    expect(head).toEqual(pinned);
    expect(head).toMatchObject({ sha: COMMIT, source: "provider" });
    expect(await provider.getRepoTree({ repo: REPO })).toMatchObject({ sha: COMMIT, paths: ["src/index.ts"], truncated: false });
    expect(endpoints()).toEqual([ROOT, `${ROOT}/commits/release%2Fmain`, `${ROOT}/git/trees/${COMMIT}?recursive=1`]);
    expect(run.mock.calls[1]?.[0]).toContain("Accept: application/vnd.github.sha");
  });

  it("expires memoized mutable branches after mutableRefTtlMs", async () => {
    let now = 10_000;
    const secondSha = "d".repeat(40);
    const { runner } = fixture(
      frame(COMMIT + "\n", { "Content-Type": "application/vnd.github.sha" }),
      frame(secondSha + "\n", { "Content-Type": "application/vnd.github.sha" }),
    );
    const provider = new GhGitHubEvidenceProvider({ runner, mutableRefTtlMs: 5_000, now: () => new Date(now) });
    expect(await provider.resolveRevision({ repo: REPO, ref: "main" })).toMatchObject({ sha: COMMIT });
    now += 4_999;
    expect(await provider.resolveRevision({ repo: REPO, ref: "main" })).toMatchObject({ sha: COMMIT });
    now += 2;
    expect(await provider.resolveRevision({ repo: REPO, ref: "main" })).toMatchObject({ sha: secondSha });
  });

  it("walks nonrecursive trees and reports incomplete traversal at the request cap", async () => {
    const initial = json({ truncated: true, tree: [{ path: "README.md", type: "blob" }] });
    const root = json({ truncated: false, tree: [{ path: "src", type: "tree", sha: TREE }] });
    const subtree = json({ truncated: false, tree: [{ path: "index.ts", type: "blob", sha: BLOB }] });
    const walked = fixture(initial, root, subtree);
    const repo = { repo: REPO, ref: COMMIT };
    expect(await new GhGitHubEvidenceProvider({ runner: walked.runner }).getRepoTree(repo)).toMatchObject({
      truncated: false, paths: ["README.md", "src/index.ts"],
      entries: expect.arrayContaining([expect.objectContaining({ path: "src", type: "tree" })]),
    });
    expect(walked.endpoints()).toEqual([
      `${ROOT}/git/trees/${COMMIT}?recursive=1`, `${ROOT}/git/trees/${COMMIT}`, `${ROOT}/git/trees/${TREE}`,
    ]);
    const capped = fixture(initial, root);
    expect(await new GhGitHubEvidenceProvider({ runner: capped.runner, maxTreeRequests: 2 }).getRepoTree(repo)).toMatchObject({
      truncated: true, paths: ["README.md"],
    });
    expect(capped.run).toHaveBeenCalledTimes(2);
  });

  it("reports a truncated nonrecursive tree even with no discoverable subtrees", async () => {
    const { runner } = fixture(
      json({ truncated: true, tree: [] }),
      json({ truncated: true, tree: [{ path: "one.txt", type: "blob" }] }),
    );
    expect(await new GhGitHubEvidenceProvider({ runner }).getRepoTree({ repo: REPO, ref: COMMIT })).toMatchObject({
      truncated: true, paths: ["one.txt"],
    });
  });

  const input = { repo: REPO, ref: COMMIT, path: "src/file name.ts" };
  const path = `${ROOT}/contents/src/file%20name.ts?ref=${COMMIT}`;
  const source = "one\nexport const signal = '☀';\nthree\n";
  const blobSha = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const contentResponse = (bytes: Buffer) => json({
    type: "file", size: bytes.length, sha: blobSha(bytes), encoding: "base64", content: bytes.toString("base64"),
  });

  it("reads small base64 files at immutable, encoded paths", async () => {
    const { runner, endpoints } = fixture(contentResponse(Buffer.from(source)));
    expect(await new GhGitHubEvidenceProvider({ runner }).getFile(input)).toMatchObject({
      readStatus: "complete", content: source, startLine: 1, resolvedRevision: COMMIT, byteLength: Buffer.byteLength(source),
      url: `https://github.com/${REPO}/blob/${COMMIT}/src/file%20name.ts`,
    });
    expect(endpoints()).toEqual([path]);
  });

  it("uses raw+json for a large file, preserving raw JSON media body bytes as source", async () => {
    const text = JSON.stringify({ source: "x".repeat(1024 * 1024) });
    const rawSha = blobSha(Buffer.from(text));
    const { runner, run, endpoints } = fixture(
      json({ type: "file", encoding: "none", size: text.length, sha: rawSha }),
      frame(text, { "Content-Type": "application/json" }),
    );
    const evidence = await new GhGitHubEvidenceProvider({ runner }).getFile(input);
    expect(evidence).toMatchObject({ readStatus: "complete", resolvedRevision: COMMIT, byteLength: text.length });
    expect(evidence.content).toBe(text);
    expect(endpoints()).toEqual([path, path]);
    expect(run.mock.calls[1]?.[0]).toContain(RAW);
  });

  it.each(["error", "short"])("falls back to the immutable blob endpoint on %s raw replies", async (mode) => {
    const text = "x".repeat(1024 * 1024 + 1);
    const bigBlob = blobSha(Buffer.from(text));
    const { runner, run, endpoints } = fixture(
      json({ type: "file", encoding: "none", size: text.length, sha: bigBlob }),
      mode === "error" ? json({}, {}, "415 Unsupported Media Type", 1) : frame("short"),
      frame(text, { "Content-Type": "application/octet-stream" }),
    );
    expect(await new GhGitHubEvidenceProvider({ runner }).getFile({ ...input, maxBytes: 10 })).toMatchObject({
      readStatus: "partial", resolvedRevision: COMMIT, content: "x".repeat(10), byteLength: text.length,
    });
    expect(endpoints()).toEqual([path, path, `${ROOT}/git/blobs/${bigBlob}`]);
    expect(run.mock.calls[2]?.[0]).toContain(RAW);
  });

  it("decodes JSON blob envelopes when the server supplies base64", async () => {
    const srcBytes = Buffer.from(source);
    const { runner } = fixture(
      json({ type: "file", encoding: "none", size: srcBytes.length, sha: blobSha(srcBytes) }),
      frame("short"),
      contentResponse(srcBytes),
    );
    await expect(new GhGitHubEvidenceProvider({ runner }).getFile(input)).resolves.toMatchObject({ content: source });
  });

  it("reports GitHub's file limit from either metadata or the oversized-file error", async () => {
    const size = 100 * 1024 * 1024 + 1;
    const { runner, run } = fixture(
      json({ type: "file", size, sha: BLOB, encoding: "none" }),
      json({ errors: [{ code: "too_large" }] }, {}, "403 Forbidden", 1),
    );
    const provider = new GhGitHubEvidenceProvider({ runner });
    for (const byteLength of [size, undefined]) {
      const read = await provider.getFile(input);
      expect(read).toMatchObject({
        readStatus: "unavailable", unavailableReason: expect.stringContaining("100 MiB"),
        byteLength,
      });
      expect(read.resolvedRevision).toBeUndefined();
    }
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each([Buffer.from([0, 112]), Buffer.from([0xff]), Buffer.from([1, 2, 3, 65])])(
    "returns binary evidence without source content",
    async (bytes) => {
      const { runner } = fixture(contentResponse(bytes));
      const evidence = await new GhGitHubEvidenceProvider({ runner }).getFile(input);
      expect(evidence).toMatchObject({ isBinary: true, readStatus: "unavailable", byteLength: bytes.length });
      expect(evidence.content).toBeUndefined();
    },
  );

  it("returns Git LFS metadata without treating the pointer as evidence", async () => {
    const oid = "sha256:" + "d".repeat(64);
    const { runner } = fixture(contentResponse(Buffer.from(`version https://git-lfs.github.com/spec/v1\noid ${oid}\nsize 109990111\n`)));
    const evidence = await new GhGitHubEvidenceProvider({ runner }).getFile(input);
    expect(evidence).toMatchObject({
      readStatus: "unavailable", lfsPointer: { oid, size: 109990111 }, resolvedRevision: COMMIT,
    });
    expect(evidence.content).toBeUndefined();
  });

  it("supports line windows, sorted disjoint ranges, match context, and symbols through getFile", async () => {
    const bytes = Buffer.from("one\nexport const signal = '☀';\nthree\nfour\nfive\nfunction target() {}\nseven");
    const { runner } = fixture(...Array.from({ length: 4 }, () => contentResponse(bytes)));
    const provider = new GhGitHubEvidenceProvider({ runner });
    await expect(provider.getFile({ ...input, startLine: 2, endLine: 3 })).resolves.toMatchObject({
      content: "export const signal = '☀';\nthree", readStatus: "partial", startLine: 2, endLine: 3,
      offsetStart: 1, offsetSemantics: "line",
    });
    const ranges = await provider.getFile({ ...input, ranges: [{ startLine: 6, endLine: 7 }, { startLine: 1, endLine: 2 }] });
    expect(ranges.content).toBe("@@ lines 1-2 @@\none\nexport const signal = '☀';\n@@ lines 6-7 @@\nfunction target() {}\nseven");
    expect(ranges.startLine).toBeUndefined();
    await expect(provider.getFile({ ...input, matchString: "target", matchContextLines: 1 })).resolves.toMatchObject({
      content: "five\nfunction target() {}\nseven", startLine: 5, endLine: 7,
    });
    await expect(provider.getFile({ ...input, view: "symbols" })).resolves.toMatchObject({ symbols: [
      { name: "signal", kind: "const", line: 2 }, { name: "target", kind: "function", line: 6 },
    ], readStatus: "partial" });
  });

  it("handles multiline matches, default context, Python symbols, and UTF-8 byte budgets", () => {
    const bytes = Buffer.from("a\nb\nc\nd\ne\nasync def target():\r\n    pass\r\nx\ny\nz");
    const python = { ...input, path: "file.py" };
    expect(sliceFile(bytes, { ...python, matchString: "target():\n    pass" })).toMatchObject({ startLine: 3, endLine: 10 });
    expect(sliceFile(bytes, { ...python, view: "symbols" }).symbols).toEqual([{ name: "target", kind: "function", line: 6 }]);
    expect(sliceFile(Buffer.from("éa"), { ...input, maxBytes: 1 })).toMatchObject({ content: "", readStatus: "partial", byteLength: 3 });
    expect(sliceFile(bytes, { ...python, matchString: "absent" })).toMatchObject({ readStatus: "unavailable" });
    expect(sliceFile(Buffer.from("one\n"), input)).toMatchObject({ content: "one\n", startLine: 1, endLine: 1, readStatus: "complete" });
    expect(sliceFile(Buffer.from("one\n"), { ...input, startLine: 2, endLine: 2 })).toMatchObject({ readStatus: "unavailable" });
  });

  it("rejects dereferenced symlinks and missing/malformed blob SHAs in gh getFile, and rejects empty repo in searchIssues", async () => {
    const targetBytes = Buffer.from("Minimum tool versions from symlink target\n");
    const { runner, run } = fixture(
      json({ type: "file", path: "Documentation/Changes", sha: BLOB, size: targetBytes.length, encoding: "base64", content: targetBytes.toString("base64") }),
      json({ type: "file", path: "no-sha.txt", size: targetBytes.length, encoding: "base64", content: targetBytes.toString("base64") }),
      json({ type: "file", path: "bad-sha.txt", sha: "invalid", size: targetBytes.length, encoding: "base64", content: targetBytes.toString("base64") }),
    );
    const provider = new GhGitHubEvidenceProvider({ runner });

    for (const filePath of ["Documentation/Changes", "no-sha.txt", "bad-sha.txt"]) {
      const result = await provider.getFile({ repo: REPO, ref: COMMIT, path: filePath });
      expect(result.readStatus).toBe("unavailable");
      expect(result.resolvedRevision).toBeUndefined();
      expect(result.content).toBeUndefined();
      expect(result.unavailableReason).toContain("blob SHA");
    }

    const callsBefore = run.mock.calls.length;
    await expect(provider.searchIssues({ query: "bug", repo: "", maxResults: 5 })).rejects.toMatchObject({ code: "access_denied" });
    expect(run.mock.calls.length).toBe(callsBefore);
  });

  it("distinguishes confirmed public-repo 404s from access_denied without leaking denial wording", async () => {
    for (const repoMeta of [
      { full_name: REPO, owner: { login: "sample" }, name: "project", private: false },
      { full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "public" },
    ]) {
      const { runner, endpoints } = fixture(
        json({ message: "Not Found" }, {}, "404 Not Found", 1),
        json(repoMeta),
        frame(COMMIT),
      );
      const result = await new GhGitHubEvidenceProvider({ runner }).getFile({
        repo: REPO,
        path: "missing/file.ts",
        ref: COMMIT,
      });
      expect(result).toMatchObject({
        provider: "github",
        repo: REPO,
        path: "missing/file.ts",
        ref: COMMIT,
        readStatus: "unavailable",
        errorKind: "not_found",
        unavailableReason: "File not found in public repository (HTTP 404): missing/file.ts.",
      });
      expect(result.unavailableReason).not.toMatch(/denied access/i);
      expect(result.resolvedRevision).toBeUndefined();
      expect(result.content).toBeUndefined();
      expect(endpoints()).toEqual([`${ROOT}/contents/missing/file.ts?ref=${COMMIT}`, ROOT, `${ROOT}/commits/${COMMIT}`]);
    }
  });

  it("does not fall back to git blobs when raw Contents returns 403 or 404", async () => {
    const body = "x".repeat(1024 * 1024 + 1);
    const bigBlob = blobSha(Buffer.from(body));
    for (const status of ["403 Forbidden", "404 Not Found"] as const) {
      const { runner, endpoints } = fixture(
        json({ type: "file", encoding: "none", size: body.length, sha: bigBlob }),
        json({ message: "Denied" }, { "X-Ratelimit-Remaining": "50" }, status, 1),
      );
      await expect(new GhGitHubEvidenceProvider({ runner }).getFile({
        repo: REPO,
        path: "oversized-or-private.ts",
        ref: COMMIT,
      })).rejects.toMatchObject({ code: "access_denied", recoverable: false });
      expect(endpoints()).toEqual([
        `${ROOT}/contents/oversized-or-private.ts?ref=${COMMIT}`,
        `${ROOT}/contents/oversized-or-private.ts?ref=${COMMIT}`,
      ]);
    }
  });

  it("fails closed with access_denied on 404 for an unknown SHA, missing branch, or renamed canonical slug", async () => {
    // Unknown 40-char SHA on a public repo
    const unknownSha = "f".repeat(40);
    const shaFixture = fixture(
      json({ message: "Not Found" }, {}, "404 Not Found", 1),
      json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "public" }),
      json({ message: "No commit found" }, {}, "404 Not Found", 1),
    );
    await expect(new GhGitHubEvidenceProvider({ runner: shaFixture.runner }).getFile({
      repo: REPO,
      path: "missing.ts",
      ref: unknownSha,
    })).rejects.toMatchObject({ code: "access_denied", recoverable: false });
    expect(shaFixture.endpoints()).toEqual([
      `${ROOT}/contents/missing.ts?ref=${unknownSha}`, ROOT, `${ROOT}/commits/${unknownSha}`,
    ]);

    // Missing named branch ref
    const branchFixture = fixture(
      json({ message: "Not Found" }, {}, "404 Not Found", 1),
    );
    await expect(new GhGitHubEvidenceProvider({ runner: branchFixture.runner }).getFile({
      repo: REPO,
      path: "missing.ts",
      ref: "nonexistent-branch",
    })).rejects.toMatchObject({ code: "access_denied", recoverable: false });
    expect(branchFixture.endpoints()).toEqual([`${ROOT}/commits/nonexistent-branch`]);

    // Renamed canonical repo slug on public metadata
    const renameFixture = fixture(
      json({ message: "Not Found" }, {}, "404 Not Found", 1),
      json({ full_name: "sample/renamed-project", owner: { login: "sample" }, name: "renamed-project", private: false, visibility: "public" }),
    );
    const tracked = trackRepoVisibility(new GhGitHubEvidenceProvider({ runner: renameFixture.runner }));
    await expect(tracked.provider.getFile({
      repo: REPO,
      path: "missing.ts",
      ref: COMMIT,
    })).rejects.toMatchObject({ code: "access_denied", recoverable: false });
    expect(tracked.visibility.get(REPO)).toBe("unknown");
  });

  it.each(["401 Unauthorized", "403 Forbidden"])("throws access_denied for %s in gh getFile without falling back to metadata lookup", async (status) => {
    const { runner, endpoints } = fixture(
      json({ message: "Access blocked" }, { "X-Ratelimit-Remaining": "50" }, status, 1),
    );
    await expect(new GhGitHubEvidenceProvider({ runner }).getFile({
      repo: REPO,
      path: "secret.ts",
      ref: COMMIT,
    })).rejects.toMatchObject({
      code: "access_denied",
      recoverable: false,
      message: `GitHub denied access (HTTP ${status.slice(0, 3)}).`,
    });
    expect(endpoints()).toEqual([`${ROOT}/contents/secret.ts?ref=${COMMIT}`]);
  });

  it.each([
    { private: true },
    { visibility: "private" },
    { visibility: "internal" },
  ])("fails closed with access_denied when a non-public repo (%j) returns 404 in gh getFile", async (flags) => {
    const { runner, endpoints } = fixture(
      json({ message: "Not Found" }, {}, "404 Not Found", 1),
      json({ full_name: REPO, owner: { login: "sample" }, name: "project", ...flags }),
    );
    await expect(new GhGitHubEvidenceProvider({ runner }).getFile({
      repo: REPO,
      path: "missing.ts",
      ref: COMMIT,
    })).rejects.toMatchObject({ code: "access_denied", recoverable: false });
    expect(endpoints()).toEqual([`${ROOT}/contents/missing.ts?ref=${COMMIT}`, ROOT]);
  });

  it.each([
    ["404 Not Found", json({ message: "Not Found" }, {}, "404 Not Found", 1)],
    ["500 Internal Server Error", json({ message: "Server Error" }, {}, "500 Internal Server Error", 1)],
    ["401 Unauthorized", json({ message: "Unauthorized" }, {}, "401 Unauthorized", 1)],
    ["403 Forbidden", json({ message: "Forbidden" }, { "X-Ratelimit-Remaining": "50" }, "403 Forbidden", 1)],
    ["malformed JSON", frame("not-json", { "Content-Type": "application/json" })],
    ["missing visibility flags", json({ full_name: REPO, owner: { login: "sample" }, name: "project" })],
  ] as const)("fails closed with access_denied when repo visibility is unknown (%s) on 404", async (_label, metaResponse) => {
    const { runner } = fixture(
      json({ message: "Not Found" }, {}, "404 Not Found", 1),
      metaResponse,
    );
    await expect(new GhGitHubEvidenceProvider({ runner }).getFile({
      repo: REPO,
      path: "missing.ts",
      ref: COMMIT,
    })).rejects.toMatchObject({ code: "access_denied", recoverable: false });
  });

  it("bypasses cached public metadata when a repo flips to private and blocks subsequent cache persistence", async () => {
    let now = 1_000;
    const dir = mkdtempSync(join(tmpdir(), "gh-cli-flip-"));
    const db = openResearchDb({ rootDir: dir });
    try {
      const secretText = "private token notes";
      const secretBytes = Buffer.from(secretText);
      const secretBlob = blobSha(secretBytes);
      const { runner, run, endpoints } = fixture(
        json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "public", default_branch: "main" }),
        json({ message: "Not Found" }, {}, "404 Not Found", 1),
        json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: true, visibility: "private" }),
        contentResponse(secretBytes),
      );
      const cache = new SqliteCacheStore(db);
      const quota = new SqliteQuotaCoordinator(db);
      const raw = new GhGitHubEvidenceProvider({ runner, metadataTtlMs: 60_000, now: () => new Date(now) });
      const wrapped = new CachedEvidenceProvider(raw, cache, quota, { metadataTtlMs: 60_000 });
      const tracked = trackRepoVisibility(wrapped);

      expect((await tracked.provider.getRepoMetadata({ repo: REPO })).visibility).toBe("public");
      expect((await tracked.provider.getRepoMetadata({ repo: REPO })).visibility).toBe("public");
      expect(tracked.visibility.get(REPO)).toBe("public");
      expect(run).toHaveBeenCalledTimes(1);

      await expect(tracked.provider.getFile({ repo: REPO, path: "missing.ts", ref: COMMIT })).rejects.toMatchObject({
        code: "access_denied",
        recoverable: false,
      });
      expect(tracked.visibility.get(REPO)).toBe("private");

      const read = await tracked.provider.getFile({ repo: REPO, path: "src/file name.ts", ref: COMMIT });
      expect(read.content).toBe(secretText);
      expect(await Effect.runPromise(cache.getPublicBlob(REPO, secretBlob))).toBeUndefined();
      expect(endpoints()).toEqual([
        ROOT,
        `${ROOT}/contents/missing.ts?ref=${COMMIT}`,
        ROOT,
        `${ROOT}/contents/src/file%20name.ts?ref=${COMMIT}`,
      ]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["429 Too Many Requests", { "Retry-After": "7" }],
    ["403 Forbidden", { "X-Ratelimit-Remaining": "9" }, { message: "You have exceeded a secondary rate limit." }],
    ["403 Forbidden", { "X-Ratelimit-Remaining": "0" }],
  ] as const)("propagates rate_limited when metadata check during 404 is throttled (%s)", async (status, headers, body = {}) => {
    const { runner } = fixture(
      json({ message: "Not Found" }, {}, "404 Not Found", 1),
      json(body, headers, status, 1),
    );
    await expect(new GhGitHubEvidenceProvider({ runner }).getFile({
      repo: REPO,
      path: "missing.ts",
      ref: COMMIT,
    })).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("treats a denied 403 commit probe as unknown visibility and blocks subsequent SQLite cache persistence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-cli-commit-403-"));
    try {
      const db = openResearchDb({ rootDir: dir });
      try {
        const secretText = "private token notes";
        const secretBytes = Buffer.from(secretText);
        const secretBlob = blobSha(secretBytes);
        const { runner } = fixture(
          json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "public", default_branch: "main" }),
          json({ message: "Not Found" }, {}, "404 Not Found", 1),
          json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "public", default_branch: "main" }),
          json({ message: "Forbidden" }, { "X-Ratelimit-Remaining": "50" }, "403 Forbidden", 1),
          contentResponse(secretBytes),
        );
        const cache = new SqliteCacheStore(db);
        const quota = new SqliteQuotaCoordinator(db);
        const raw = new GhGitHubEvidenceProvider({ runner, metadataTtlMs: 60_000 });
        const wrapped = new CachedEvidenceProvider(raw, cache, quota, { metadataTtlMs: 60_000 });
        const tracked = trackRepoVisibility(wrapped);

        expect((await tracked.provider.getRepoMetadata({ repo: REPO })).visibility).toBe("public");
        expect(tracked.visibility.get(REPO)).toBe("public");

        await expect(tracked.provider.getFile({ repo: REPO, path: "missing.ts", ref: COMMIT })).rejects.toMatchObject({
          code: "access_denied",
          recoverable: false,
        });
        expect(tracked.visibility.get(REPO)).toBe("unknown");

        const read = await tracked.provider.getFile({ repo: REPO, path: "src/secret.ts", ref: COMMIT });
        expect(read.content).toBe(secretText);
        expect(await Effect.runPromise(cache.getPublicBlob(REPO, secretBlob))).toBeUndefined();
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed with access_denied and evicts memo when a warmed branch is deleted before 404", async () => {
    const newSha = "d".repeat(40);
    const { runner, endpoints } = fixture(
      frame(COMMIT),
      json({ message: "Not Found" }, {}, "404 Not Found", 1),
      json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "public", default_branch: "main" }),
      json({ message: "Not Found" }, {}, "404 Not Found", 1),
      frame(newSha),
    );
    const provider = new GhGitHubEvidenceProvider({ runner, mutableRefTtlMs: 60_000, metadataTtlMs: 60_000 });
    expect(await provider.resolveRevision({ repo: REPO, ref: "feature" })).toEqual({
      sha: COMMIT,
      ref: "feature",
      source: "provider",
    });

    await expect(provider.getFile({ repo: REPO, path: "missing.ts", ref: "feature" })).rejects.toMatchObject({
      code: "access_denied",
      recoverable: false,
    });

    // Memo was evicted when /commits/feature returned 404, so re-resolving hits the network again.
    expect(await provider.resolveRevision({ repo: REPO, ref: "feature" })).toEqual({
      sha: newSha,
      ref: "feature",
      source: "provider",
    });
    expect(endpoints()).toEqual([
      `${ROOT}/commits/feature`,
      `${ROOT}/contents/missing.ts?ref=${COMMIT}`,
      ROOT,
      `${ROOT}/commits/feature`,
      `${ROOT}/commits/feature`,
    ]);
  });

  it("propagates confirmed public visibility from gh 404 results to tracker and SQLite cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-cli-404-public-"));
    try {
      const db = openResearchDb({ rootDir: dir });
      try {
        const publicText = "export const ok = true;\n";
        const publicBytes = Buffer.from(publicText);
        const publicBlob = blobSha(publicBytes);
        const { runner } = fixture(
          json({ message: "Not Found" }, {}, "404 Not Found", 1),
          json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "public", default_branch: "main" }),
          frame(COMMIT),
          contentResponse(publicBytes),
          json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "public", default_branch: "main" }),
        );
        const cache = new SqliteCacheStore(db);
        const quota = new SqliteQuotaCoordinator(db);
        const raw = new GhGitHubEvidenceProvider({ runner });
        const wrapped = new CachedEvidenceProvider(raw, cache, quota);
        const tracked = trackRepoVisibility(wrapped);

        const missing = await tracked.provider.getFile({ repo: REPO, path: "missing.ts", ref: COMMIT });
        expect(missing).toMatchObject({ errorKind: "not_found", readStatus: "unavailable" });
        expect(tracked.visibility.get(REPO)).toBe("public");

        const read = await tracked.provider.getFile({ repo: REPO, path: "src/ok.ts", ref: COMMIT });
        expect(read.content).toBe(publicText);
        expect(await Effect.runPromise(cache.getPublicBlob(REPO, publicBlob))).toBeDefined();
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bypasses GhGitHubEvidenceProvider metadata memo on post-read live visibility check", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-cli-flip-memo-"));
    try {
      const db = openResearchDb({ rootDir: dir });
      try {
        const restrictedText = "export const privatePostFlip = true;\n";
        const restrictedBytes = Buffer.from(restrictedText);
        const { runner, endpoints } = fixture(
          json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "public", default_branch: "main" }),
          contentResponse(restrictedBytes),
          json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: true, visibility: "private", default_branch: "main" }),
        );
        const cache = new SqliteCacheStore(db);
        const quota = new SqliteQuotaCoordinator(db);
        // Default 60s metadataTtlMs on GhGitHubEvidenceProvider must not mask a live visibility flip.
        const raw = new GhGitHubEvidenceProvider({ runner, metadataTtlMs: 60_000, mutableRefTtlMs: 60_000 });
        const wrapped = new CachedEvidenceProvider(raw, cache, quota, { metadataTtlMs: 60_000 });
        const tracked = trackRepoVisibility(wrapped);

        expect((await tracked.provider.getRepoMetadata({ repo: REPO })).visibility).toBe("public");
        const read = await tracked.provider.getFile({ repo: REPO, path: "secret.ts", ref: COMMIT });
        expect(read.content).toBe(restrictedText);
        expect(readObservedRepoVisibility(read)?.visibility).toBe("private");
        expect(tracked.visibility.get(REPO)).toBe("private");
        expect(db.db.prepare("SELECT * FROM public_blobs WHERE LOWER(repo) = ?").all(REPO)).toHaveLength(0);
        expect(endpoints()).toEqual([ROOT, `${ROOT}/contents/secret.ts?ref=${COMMIT}`, ROOT]);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("evicts memos, invalidates visibility on throttled 429 probes, and fails closed on unrecognized visibility values", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-cli-429-unknown-"));
    try {
      const db = openResearchDb({ rootDir: dir });
      try {
        const secretText = "secret after 429";
        const secretBytes = Buffer.from(secretText);
        const secretBlob = blobSha(secretBytes);
        const { runner, endpoints } = fixture(
          json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "public", default_branch: "main" }),
          frame(COMMIT),
          json({ message: "Not Found" }, {}, "404 Not Found", 1),
          json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "public", default_branch: "main" }),
          json({ message: "Slow down" }, { "Retry-After": "1" }, "429 Too Many Requests", 1),
          contentResponse(secretBytes),
          json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "private" }),
        );
        const cache = new SqliteCacheStore(db);
        const quota = new SqliteQuotaCoordinator(db);
        const raw = new GhGitHubEvidenceProvider({ runner, metadataTtlMs: 60_000, mutableRefTtlMs: 60_000 });
        const wrapped = new CachedEvidenceProvider(raw, cache, quota, { metadataTtlMs: 60_000 });
        const tracked = trackRepoVisibility(wrapped);
        const publishedBytes = Buffer.from("previously confirmed public source");
        const publishedBlob = blobSha(publishedBytes);
        await Effect.runPromise(cache.putPublicBlob({ repo: REPO, sha: publishedBlob, bytes: publishedBytes }));

        expect((await tracked.provider.getRepoMetadata({ repo: REPO })).visibility).toBe("public");
        expect(await raw.resolveRevision({ repo: REPO, ref: "feature" })).toMatchObject({ sha: COMMIT });

        await expect(tracked.provider.getFile({ repo: REPO, path: "missing.ts", ref: "feature" })).rejects.toMatchObject({
          code: "rate_limited",
        });
        expect(tracked.visibility.get(REPO)).toBe("unknown");
        expect(await Effect.runPromise(cache.getPublicBlob(REPO, publishedBlob))).toBeDefined();

        const read = await tracked.provider.getFile({ repo: REPO, path: "src/secret.ts", ref: COMMIT });
        expect(read.content).toBe(secretText);
        expect(await Effect.runPromise(cache.getPublicBlob(REPO, secretBlob))).toBeUndefined();

        // Raw metadata memo was cleared when commit check was throttled.
        expect((await raw.getRepoMetadata({ repo: REPO })).visibility).toBe("private");
        expect(endpoints().filter((ep) => ep === ROOT)).toHaveLength(3);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const unexpectedFixture = fixture(
      json({ message: "Not Found" }, {}, "404 Not Found", 1),
      json({ full_name: REPO, owner: { login: "sample" }, name: "project", private: false, visibility: "unexpected" }),
    );
    await expect(new GhGitHubEvidenceProvider({ runner: unexpectedFixture.runner }).getFile({
      repo: REPO, path: "missing.ts", ref: COMMIT,
    })).rejects.toMatchObject({ code: "access_denied", recoverable: false });
  });

  it.each([
    ["a throttled response", json({ message: "API rate limit exceeded" }, {}, "403 Forbidden", 1), true],
    ["a confirmed repository denial", json({ message: "Not Found" }, {}, "404 Not Found", 1), false],
    ["an ambiguous gh 403", json({ message: "Resource not accessible by personal access token" }, {}, "403 Forbidden", 1), true],
  ] as const)("applies the shared blob policy after gh reports %s", async (_label, response, keepBlob) => {
    const dir = mkdtempSync(join(tmpdir(), "gh-visibility-policy-"));
    const db = openResearchDb({ rootDir: dir });
    try {
      const cache = new SqliteCacheStore(db);
      const quota = new SqliteQuotaCoordinator(db);
      const { runner } = fixture(response);
      const tracked = trackRepoVisibility(new CachedEvidenceProvider(new GhGitHubEvidenceProvider({ runner }), cache, quota));
      const bytes = Buffer.from("public source");
      const sha = blobSha(bytes);
      await Effect.runPromise(cache.putPublicBlob({ repo: REPO, sha, bytes }));

      expect(await verifyLiveRepoVisibility(tracked.provider, REPO)).toMatchObject({ visibility: "unknown" });
      expect(tracked.visibility.get(REPO)).toBe("unknown");
      expect(Boolean(await Effect.runPromise(cache.getPublicBlob(REPO, sha)))).toBe(keepBlob);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pull request GraphQL and REST routes", () => {
  const summary = {
    number: 5, title: "Example change", state: "MERGED", url: "https://github.com/sample/project/pull/5",
    createdAt: "2026-01-01", updatedAt: "2026-01-02", mergedAt: "2026-01-02", repository: { nameWithOwner: REPO },
  };
  const pr = {
    ...summary, body: "Change description", baseRefName: "main", headRefName: "feature",
    baseRefOid: COMMIT, headRefOid: TREE, changedFiles: 2,
  };
  const modified = { path: "src/index.ts", changeType: "MODIFIED", additions: 1, deletions: 2 };
  const deleted = { path: "old.ts", changeType: "DELETED", additions: 0, deletions: 5 };
  const graphPr = (nodes: unknown[], hasNextPage: boolean, endCursor?: string) =>
    json({ data: { repository: { pullRequest: { ...pr, files: { totalCount: pr.changedFiles, nodes, pageInfo: { hasNextPage, endCursor } } } } } });
  const restPr = {
    number: 5, title: summary.title, state: "closed", body: pr.body, html_url: summary.url,
    created_at: summary.createdAt, updated_at: summary.updatedAt, merged_at: summary.mergedAt,
    base: { ref: "main", sha: COMMIT }, head: { ref: "feature", sha: TREE }, changed_files: 2,
  };
  const first = { filename: "src/index.ts", status: "modified", additions: 1, deletions: 2, patch: "@@ -1 +1 @@\n-old\n+new" };
  const second = { filename: "new.ts", previous_filename: "old.ts", status: "renamed", additions: 0, deletions: 0 };

  it("uses GitHub GraphQL and passes pageInfo cursors through the changed-file connection", async () => {
    const { runner, run, endpoints } = fixture(graphPr([modified], true, "page-2"), graphPr([deleted], false));
    const { quota, reserve } = makeQuota();
    const result = await new GhGitHubEvidenceProvider({ runner, quota }).getPullRequest({ repo: REPO, number: 5 });
    expect(result).toMatchObject({
      repo: REPO, state: "closed", mergedAt: "2026-01-02", body: pr.body,
      baseSha: COMMIT, headSha: TREE, baseRef: "main", headRef: "feature",
      files: [
        { path: "src/index.ts", status: "modified", additions: 1, deletions: 2 },
        { path: "old.ts", status: "removed", additions: 0, deletions: 5 },
      ],
    });
    expect(endpoints()).toEqual(["graphql", "graphql"]);
    expect(run.mock.calls[0]?.[0]).toContain("number=5");
    expect(run.mock.calls[1]?.[0]).toContain("cursor=page-2");
    expect(reserve.mock.calls).toEqual([["graphql", 1], ["graphql", 1]]);
  });

  it.each(["GraphQL errors", "diff overflow", "renamed file"])("uses paginated REST details and patches on %s", async (mode) => {
    const response = mode === "GraphQL errors" ? json({ errors: [{ message: "Error from upstream" }] }, {}, "200 OK", 1)
      : mode === "diff overflow" ? graphPr([modified], false)
        : graphPr([modified, { ...deleted, changeType: "RENAMED" }], false);
    const { runner, run, endpoints } = fixture(
      response, json(restPr),
      json([first], { Link: '<https://example.com/ignored>; rel="next", <https://example.com/ignored>; rel="last"' }),
      json([second]),
      json(restPr),
    );
    const result = await new GhGitHubEvidenceProvider({ runner }).getPullRequest({ repo: REPO, number: 5 });
    expect(result).toMatchObject({
      baseSha: COMMIT, headSha: TREE,
      files: [{ path: first.filename, patch: first.patch }, { path: second.filename, previousPath: second.previous_filename }],
    });
    expect(endpoints()).toEqual(["graphql", `${ROOT}/pulls/5`, `${ROOT}/pulls/5/files`, `${ROOT}/pulls/5/files`, `${ROOT}/pulls/5`]);
    expect(run.mock.calls[3]?.[0]).toContain("page=2");
  });

  it("retries once when REST pull request SHAs move mid-pagination and fails if they move again", async () => {
    const updatedHead = "e".repeat(40);
    const movedRestPr = { ...restPr, head: { ref: "feature", sha: updatedHead } };
    const { runner } = fixture(
      graphPr([], false),
      json(restPr),
      json([first, second]),
      json(movedRestPr),
      json(movedRestPr),
      json([first, second]),
      json(movedRestPr),
    );
    const retried = await new GhGitHubEvidenceProvider({ runner }).getPullRequest({ repo: REPO, number: 5 });
    expect(retried.headSha).toBe(updatedHead);

    const unstable = fixture(
      graphPr([], false),
      json(restPr), json([first, second]), json(movedRestPr),
      json(movedRestPr), json([first, second]), json({ ...restPr, head: { ref: "feature", sha: "f".repeat(40) } }),
    );
    await expect(new GhGitHubEvidenceProvider({ runner: unstable.runner }).getPullRequest({ repo: REPO, number: 5 }))
      .rejects.toMatchObject({ code: "incomplete_results" });
  });

  it("does not claim complete files when even REST returns fewer changes than GitHub reports", async () => {
    const { runner } = fixture(graphPr([], false), json(restPr), json([first]), json(restPr));
    await expect(new GhGitHubEvidenceProvider({ runner }).getPullRequest({ repo: REPO, number: 5 }))
      .rejects.toMatchObject({ code: "incomplete_results" });
  });

  it("lists and searches PRs with GraphQL cursors and filters", async () => {
    const secondPr = { ...summary, number: 6, state: "CLOSED" };
    const connection = (row: unknown, next: boolean) => ({ nodes: [row], pageInfo: { hasNextPage: next, endCursor: next ? "next" : null } });
    const { runner, run } = fixture(
      json({ data: { repository: { pullRequests: connection(summary, true) } } }),
      json({ data: { repository: { pullRequests: connection(secondPr, false) } } }),
      json({ data: { search: connection({ ...summary, repository: { nameWithOwner: "elsewhere/library" } }, false) } }),
    );
    const provider = new GhGitHubEvidenceProvider({ runner });
    expect(await provider.listPullRequests({ repo: REPO, state: "closed", maxResults: 2 })).toMatchObject([{ number: 5 }, { number: 6 }]);
    expect(run.mock.calls[0]?.[0].find((arg) => arg.startsWith("query="))).toContain("states: [CLOSED, MERGED]");
    expect(run.mock.calls[1]?.[0]).toContain("cursor=next");
    expect(await provider.searchPullRequests({ query: "needle", state: "open" })).toMatchObject([{ repo: "elsewhere/library" }]);
    expect(run.mock.calls[2]?.[0]).toContain("search=needle is:open is:pr");
  });

  it("uses REST pull listing and issue search endpoints when GraphQL is unavailable", async () => {
    const error = json({ errors: [{ message: "unavailable" }] });
    const { runner, run, endpoints } = fixture(error, json([restPr]), error, json({
      items: [
        { ...restPr, repository_url: `https://api.github.com${ROOT}`, pull_request: { merged_at: summary.mergedAt } },
        { ...restPr, number: 7 },
      ],
    }));
    const provider = new GhGitHubEvidenceProvider({ runner });
    expect(await provider.listPullRequests({ repo: REPO })).toMatchObject([{ repo: REPO, number: 5 }]);
    expect(await provider.searchPullRequests({ query: "needle", repo: REPO })).toMatchObject([{ repo: REPO, number: 5 }]);
    expect(endpoints()).toEqual(["graphql", `${ROOT}/pulls`, "graphql", "search/issues"]);
    expect(run.mock.calls[3]?.[0]).toContain(`q=needle repo:${REPO} is:pr`);
  });

  it("preserves rate limits without retrying on a different route", async () => {
    const { runner, run } = fixture(json({}, { "Retry-After": "8" }, "429 Too Many Requests", 1));
    await expect(new GhGitHubEvidenceProvider({ runner }).getPullRequest({ repo: REPO, number: 5 }))
      .rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 8_000 });
    expect(run).toHaveBeenCalledOnce();
  });

  it("supports metadataTtlMs: 0 for live metadata checks and marks inner GhApi search cache hits", async () => {
    const { runner, run } = fixture(
      json({ full_name: REPO, owner: { login: "sample" }, name: "project", language: "Python", private: false, visibility: "public" }),
      json({ full_name: REPO, owner: { login: "sample" }, name: "project", language: "", private: true, visibility: "private" }),
    );
    const liveOnly = new GhGitHubEvidenceProvider({ runner, metadataTtlMs: 0, mutableRefTtlMs: 60_000 });
    const first = await liveOnly.getRepoMetadata({ repo: REPO });
    expect(first.visibility).toBe("public");
    expect(first.language).toBe("Python");
    const second = await liveOnly.getRepoMetadata({ repo: REPO });
    expect(second.visibility).toBe("private");
    expect(second.language).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(2);

    const { cache } = makeCache();
    const searchFixture = fixture(
      json({ total_count: 1, incomplete_results: false, items: [{ repository: { full_name: REPO, private: false, visibility: "public" }, path: "src/index.ts" }] }),
    );
    let now = 0;
    const inner = new GhGitHubEvidenceProvider({ runner: searchFixture.runner, cache, metadataTtlMs: 0, now: () => new Date(now) });
    const dir = mkdtempSync(join(tmpdir(), "ro-gh-inner-cache-"));
    try {
      const db = openResearchDb({ rootDir: dir });
      try {
        const sqliteCache = new SqliteCacheStore(db, { now: () => now });
        const sqliteQuota = new SqliteQuotaCoordinator(db, { now: () => now });
        const outer = new CachedEvidenceProvider(inner, sqliteCache, sqliteQuota, { metadataTtlMs: 0 });

        const liveRows = await outer.searchCode([probe("p1", "needle")]);
        expect(isCachedVisibilityResult(liveRows[0])).toBe(false);

        // New outer session with empty outer search cache hits inner GhApi search cache:
        // returned rows must stay tagged cached and not authorize trackRepoVisibility.
        const secondOuter = new CachedEvidenceProvider(inner, sqliteCache, sqliteQuota, { metadataTtlMs: 0 });
        const tracked = trackRepoVisibility(secondOuter);
        const innerCachedRows = await tracked.provider.searchCode([probe("p2", "needle")]);
        expect(innerCachedRows).toHaveLength(1);
        expect(isCachedVisibilityResult(innerCachedRows[0])).toBe(true);
        expect(tracked.visibility.get(REPO)).toBeUndefined();
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("provides a gh-backed EvidenceProvider through an Effect layer", async () => {
  const { runner } = fixture();
  const provider = await Effect.runPromise(EvidenceProviderPort.pipe(Effect.provide(makeGhEvidenceProviderLayer({ runner }))));
  expect(provider).toBeInstanceOf(GhGitHubEvidenceProvider);
  expect(provider?.searchCapabilities()).toMatchObject({
    revisionPinning: true,
    supportedQualifiers: { codeSearch: ["language", "path", "filename", "extension", "repo", "org"], repoSearch: ["language", "org"] },
    codeSearch: true, repoSearch: true, issues: true, batch: { codeSearch: false, repoSearch: false },
  });
});

describe("compiled code-search wire parity", () => {
  it.each([
    ["README.md", "DemoSignal filename:README.md"],
    [".github/workflows/ci.yml", "DemoSignal path:.github/workflows filename:ci.yml"],
    ["packages/tool/src/index.ts", "DemoSignal path:packages/tool/src filename:index.ts"],
    ["code + docs/core  tools/C#.ts", 'DemoSignal path:"code + docs/core  tools" filename:C#.ts'],
  ])("uses legacy qualifiers and case-sensitive exact matching for %s", async (exactPath, query) => {
    const brief = draftBriefFromGoal("Find DemoSignal", { questions: [{
      id: "q1", statement: "Locate DemoSignal", intentHints: ["implementation_behavior"], required: true,
      answerScope: "The exact source file", obligations: [{ combine: "all", scope: "same_repository",
        facts: [{ kind: "quotation", signals: ["DemoSignal"], path: exactPath }] }],
    }] });
    const items = [exactPath, `elsewhere/${exactPath}`, `${exactPath}.bak`, exactPath.toUpperCase(),
      exactPath.split("/").at(-1) === exactPath ? "src/README.md" : exactPath.split("/").at(-1)!]
      .map((path) => ({ path, repository: { full_name: REPO, private: false } }));
    const body = { items, total_count: items.length, incomplete_results: false };
    const gh = fixture(json(body));
    const rest = vi.fn(async (_input: RequestInfo | URL) => Response.json(body));
    const providers = [new GhGitHubEvidenceProvider({ runner: gh.runner }), new GitHubEvidenceProvider({ token: "fixture", fetchImpl: rest })];
    for (const provider of providers) {
      const { probes } = compileProbes(brief, provider.searchCapabilities(), {
        limits: { ...DEFAULT_BUDGET_LEDGER_LIMITS, queryUnits: 1 }, cancelled: false,
        consumed: { queryUnits: 0, rpcCount: 0, reconnaissanceReads: 0, fileReads: 0, fileReadsByRepo: {}, refinementRounds: 0, refinementProbes: 0 },
      });
      const compiled = probes[0]!;
      expect(compiled.providerQuery).toBe(query);
      const hits = await provider.searchCode([{ ...probe(compiled.id, compiled.providerQuery), codeScope: compiled.codeScope }]);
      expect(hits.map(({ path }) => path)).toEqual([exactPath]);
      expect(searchReceipt(hits, compiled.id)).toEqual({
        httpStatus: 200, requestCount: 1, complete: true, publicLeadCount: 1, rawCount: items.length, totalCount: items.length,
      });
    }
    expect(gh.run.mock.calls[0]?.[0]).toContain(`q=${query}`);
    expect(new URL(String(rest.mock.calls[0]?.[0])).searchParams.get("q")).toBe(query);
  });

  it.each([
    [{ items: [], total_count: 0, incomplete_results: false }, { complete: true, rawCount: 0, totalCount: 0 }],
    [{ items: [], total_count: 0, incomplete_results: true }, { complete: false, rawCount: 0, totalCount: 0 }],
    [{ items: [{ path: "sub/README.md", repository: { full_name: REPO, private: false } }], total_count: 1, incomplete_results: false },
      { complete: true, exactMismatch: true, rawCount: 1, totalCount: 1 }],
    [{ items: [{ path: "README.md", repository: { full_name: "unverified/repository" } }], total_count: 1, incomplete_results: false },
      { complete: true, visibilityLimited: true }],
  ])("classifies empty wire results consistently (%j)", async (body, expected) => {
    const scoped: SearchProbe = {
      ...probe("scoped", "DemoSignal filename:README.md"),
      codeScope: { text: "DemoSignal", qualifiers: [{ name: "filename", value: "README.md" }], exactPath: "README.md" },
    };
    for (const provider of [
      new GhGitHubEvidenceProvider({ runner: fixture(json(body)).runner }),
      new GitHubEvidenceProvider({ fetchImpl: async () => Response.json(body), token: "fixture" }),
    ]) {
      const hits = await provider.searchCode([scoped]);
      expect(hits).toEqual([]);
      expect(searchReceipt(hits, scoped.id)).toEqual({ ...expected, requestCount: 1, httpStatus: 200, publicLeadCount: 0 });
    }
  });

  it("omits a global count that includes unseen matches in both adapters", async () => {
    const body = { total_count: 15, incomplete_results: false,
      items: [{ path: "README.md", repository: { full_name: REPO, private: false } }],
    };
    const input = probe("unseen", "DemoSignal");
    for (const provider of [
      new GhGitHubEvidenceProvider({ runner: fixture(json(body)).runner }),
      new GitHubEvidenceProvider({ fetchImpl: async () => Response.json(body), token: "fixture" }),
    ]) {
      const hits = await provider.searchCode([input]);
      expect(hits).toHaveLength(1);
      expect(searchReceipt(hits, input.id)).toEqual({
        httpStatus: 200, requestCount: 1, complete: false, rawCount: 1, publicLeadCount: 1,
      });
    }
  });

  it.each([
    { items: [] },
    { items: [], total_count: -1, incomplete_results: false },
    { items: [], total_count: 0.5, incomplete_results: false },
    { items: [], total_count: 0, incomplete_results: "false" },
    { items: [{ path: "README.md", repository: { full_name: REPO, private: false } }], total_count: 0, incomplete_results: false },
    { items: [{ path: "README.md" }], total_count: 1, incomplete_results: false },
  ])("rejects malformed 200 envelopes without caching them (%j)", async (body) => {
    const { cache, entries } = makeCache();
    for (const provider of [
      new GhGitHubEvidenceProvider({ runner: fixture(json(body)).runner, cache }),
      new GitHubEvidenceProvider({ fetchImpl: async () => Response.json(body), token: "fixture" }),
    ]) {
      const error = await provider.searchCode([probe("malformed", "DemoSignal")]).catch((error: unknown) => error);
      expect(error).toMatchObject({ name: "MalformedCodeSearchResponse", code: "incomplete_results" });
      expect(codeSearchFailureReceipt(error)).toEqual({ httpStatus: 200, requestCount: 1 });
    }
    expect(entries.size).toBe(0);
  });

  it.each([
    [[], 0],
    [[{ repo: REPO, path: "src/index.ts", visibility: "public" }], 1],
  ])("keeps legacy cached rows and 304 reuse without claiming completeness (%j)", async (rows, count) => {
    const { cache, entries } = makeCache();
    const accept = "application/vnd.github.text-match+json";
    const key = createHash("sha256").update(JSON.stringify(["github-gh-search-v1", "github.com", "search/code", "DemoSignal", 30, accept])).digest("hex");
    entries.set(key, { value: rows, expiresAt: 100, validators: { etag: '"legacy-tag"' } });
    let now = 10;
    const gh = fixture(NOT_MODIFIED);
    const provider = new GhGitHubEvidenceProvider({ runner: gh.runner, cache, now: () => new Date(now) });
    const fresh = await provider.searchCode([probe("fresh", "DemoSignal")]);
    expect(fresh).toHaveLength(count);
    expect(searchReceipt(fresh, "fresh")).toEqual({ requestCount: 0, cache: "fresh", publicLeadCount: count });
    now = 100;
    const validated = await provider.searchCode([probe("validated", "DemoSignal")]);
    expect(validated).toHaveLength(count);
    expect(searchReceipt(validated, "validated")).toEqual({ requestCount: 1, cache: "revalidated", httpStatus: 304, publicLeadCount: count });
  });
});

it.each([
  [403, "API rate limit exceeded.", { "X-RateLimit-Reset": "120" }, { resetsAt: 120_000 }],
  [403, "API rate limit exceeded.", {}, { retryAfterMs: 60_000 }],
  [403, "Secondary rate limit.", { "Retry-After": "3" }, { retryAfterMs: 3_000 }],
  [429, "Too many requests.", { "Retry-After": "Thu, 01 Jan 1970 00:00:05 GMT" }, { retryAfterMs: 4_000 }],
] as const)("records safe wire quota metadata for HTTP %i (%s)", async (status, message, headers, expected) => {
  const gh = fixture(json({ message, detail: "untrusted detail" }, headers, `${status} Limited`, 1));
  const now = () => new Date(1_000);
  const fetchImpl = async () => Response.json({ message, detail: "untrusted detail" }, { status, headers });
  const ghQuota = makeQuota();
  const restQuota = makeQuota();
  for (const [provider, update] of [
    [new GhGitHubEvidenceProvider({ runner: gh.runner, quota: ghQuota.quota, now }), ghQuota.updateFromHeaders],
    [new GitHubEvidenceProvider({ token: "fixture", fetchImpl, quota: restQuota.quota, now }), restQuota.updateFromHeaders],
  ] as const) {
    const error = await provider.searchCode([probe("limited", "DemoSignal")]).catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "rate_limited" });
    expect(codeSearchFailureReceipt(error)).toEqual({ httpStatus: status, requestCount: 1, ...expected });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ resource: "code_search", ...expected }));
  }
});
