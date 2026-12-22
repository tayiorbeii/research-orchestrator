import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubEvidenceProvider } from "../src/adapters/GitHubEvidenceProvider.js";
import { CachedEvidenceProvider, openResearchDb, SqliteCacheStore, SqliteQuotaCoordinator } from "../src/adapters/sqlite-store/index.js";
import { hashSearchCacheKey } from "../src/adapters/sqlite-store/SqliteCacheStore.js";
import { searchReceipt } from "../src/core/ports/searchCodeReceipt.js";
import type { SearchProbe } from "../src/schemas/searchProbe.js";
import { getFileCapability } from "../src/core/contracts/evidence.js";
import { EvidenceProviderPort } from "../src/core/ports/EvidenceProvider.js";
import {
  markObservedRepoVisibility,
  readObservedRepoVisibility,
  ResearchRuntimePort,
  trackRepoVisibility,
} from "../src/core/ports/ResearchRuntime.js";
import { looksLikeSecret, redactSecrets } from "../src/core/redact.js";

const scratchDirs: string[] = [];
const blobDigest = (bytes: Buffer | string) => {
  const buf = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
  return createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("GitHubEvidenceProvider authentication", () => {
  it("resolves a branch to a bare commit SHA and reads files at that SHA", async () => {
    const sha = "abcdef0123456789abcdef0123456789abcdef01";
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/repos/acme/tool/commits/main")) return new Response(sha, { status: 200 });
      if (url.includes("/contents/README.md")) {
        return new Response(JSON.stringify({
          path: "README.md",
          sha: blobDigest("hello"),
          size: 5,
          content: Buffer.from("hello").toString("base64"),
          encoding: "base64",
        }), { status: 200 });
      }
      throw new Error(`unexpected URL ${url}; Accept=${new Headers(init?.headers).get("Accept")}`);
    });
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    expect(provider.searchCapabilities().revisionPinning).toBe(true);
    const resolution = await provider.resolveRevision({ repo: "acme/tool", ref: "main" });
    expect(resolution).toEqual({ sha, ref: "main", source: "provider" });
    const file = await provider.getFile({ repo: "acme/tool", path: "README.md", ref: sha });
    expect(file.content).toBe("hello");
    expect(fetchImpl).toHaveBeenNthCalledWith(1, "https://api.github.com/repos/acme/tool/commits/main", expect.objectContaining({ headers: expect.objectContaining({ Accept: "application/vnd.github.sha" }) }));
    expect(String(fetchImpl.mock.calls[1]?.[0])).toContain(`/contents/README.md?ref=${sha}`);
  });

  it("searches issues with is:issue and filters pull requests, then reads issue details", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/search/issues")) return new Response(JSON.stringify({ items: [
        { repository_url: "https://api.github.com/repos/acme/tool", number: 7, title: "Proposal", body: "Custom rules", state: "open", html_url: "https://github.com/acme/tool/issues/7", created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-02T00:00:00Z" },
        { repository_url: "https://api.github.com/repos/acme/tool", number: 8, title: "PR", body: "", state: "open", html_url: "https://github.com/acme/tool/pull/8", created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-02T00:00:00Z", pull_request: { url: "..." } },
      ] }), { status: 200 });
      return new Response(JSON.stringify({ repository_url: "https://api.github.com/repos/acme/tool", number: 7, title: "Proposal", body: "Custom rules", state: "closed", html_url: "https://github.com/acme/tool/issues/7", created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-02T00:00:00Z" }), { status: 200 });
    });
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    const found = await provider.searchIssues({ query: "custom rules", repo: "acme/tool", maxResults: 4 });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ repo: "acme/tool", number: 7, createdAt: "2025-01-01T00:00:00Z" });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("/search/issues?q=custom%20rules%20repo%3Aacme%2Ftool+is%3Aissue&per_page=4");
    expect(await provider.getIssue({ repo: "acme/tool", number: 7 })).toMatchObject({ state: "closed", updatedAt: "2025-01-02T00:00:00Z" });
    expect(String(fetchImpl.mock.calls[1]?.[0])).toBe("https://api.github.com/repos/acme/tool/issues/7");
  });

  it("rejects pull requests returned by the REST issues endpoint", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({
        repository_url: "https://api.github.com/repos/acme/tool",
        number: 8,
        title: "Open PR",
        body: "PR body",
        state: "open",
        html_url: "https://github.com/acme/tool/pull/8",
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-01-02T00:00:00Z",
        pull_request: { url: "https://api.github.com/repos/acme/tool/pulls/8" },
      }), { status: 200 }),
    );
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    await expect(provider.getIssue({ repo: "acme/tool", number: 8 })).rejects.toMatchObject({
      code: "access_denied",
      message: expect.stringMatching(/pull request/i),
    });
  });

  it("uses gh auth when no token environment variable is configured", async () => {
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "");
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ items: [] }), { status: 200 }),
    );
    const provider = new GitHubEvidenceProvider({
      fetchImpl,
      getGhToken: () => "gh-cli-token",
    });

    expect(provider.configured).toBe(true);
    await provider.searchRepos({ query: "example", maxResults: 1 });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.github.com/search/repositories?q=example&per_page=1",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer gh-cli-token" }),
      }),
    );
  });

  it("prefers an explicitly configured token over gh auth", () => {
    const getGhToken = vi.fn(() => "gh-cli-token");
    const provider = new GitHubEvidenceProvider({ token: "explicit-token", getGhToken });

    expect(provider.configured).toBe(true);
    expect(getGhToken).not.toHaveBeenCalled();
  });

  it("is unconfigured when neither env credentials nor gh auth are available", () => {
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "");
    const provider = new GitHubEvidenceProvider({ getGhToken: () => undefined });

    expect(provider.configured).toBe(false);
  });

  it("treats a private-repository 404 as access denial and does not retry", async () => {
    const fetchImpl = vi.fn(async () => new Response("not found", { status: 404 }));
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    await expect(provider.searchRepos({ query: "private repo" })).rejects.toMatchObject({ code: "access_denied" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("strips search queries from errors and redacts ghu_/ghs_/ghr_ tokens", async () => {
    const sentinel = "sensitive-search-sentinel";
    const fetchImpl = vi.fn(async () => new Response("rate error", { status: 404 }));
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    await expect(provider.searchCode([{
      id: "p1", kind: "recall", query: sentinel, rationale: "test", expectedSignals: [],
    }])).rejects.toSatisfy((error: Error) => !error.message.includes(sentinel) && error.message.includes("/search/code"));

    for (const prefix of ["ghp", "gho", "ghu", "ghs", "ghr"]) {
      const sample = `${prefix}_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456`;
      expect(looksLikeSecret(sample)).toBe(true);
      expect(redactSecrets(`Authorization: ${sample}`)).not.toContain(sample);
    }
  });

  it("classifies 429 and secondary 403 responses as rate_limited and updates SQLite quota cooldowns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-rest-quota-"));
    scratchDirs.push(dir);
    const db = openResearchDb({ rootDir: dir });
    let now = 1_800_000_000_000;
    try {
      const quota = new SqliteQuotaCoordinator(db, { now: () => now });
      const fetchImpl = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), {
          status: 403,
          headers: { "Retry-After": "12", "X-RateLimit-Remaining": "5", "X-RateLimit-Reset": `${now / 1_000 + 3_600}` },
        }))
        .mockResolvedValueOnce(new Response("too many", {
          status: 429,
          headers: { "X-RateLimit-Remaining": "0", "Retry-After": "5" },
        }));

      const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl, quota, now: () => new Date(now) });
      await expect(provider.getRepoMetadata({ repo: "acme/tool" })).rejects.toMatchObject({ code: "rate_limited" });
      expect(Effect.runSync(quota.tryReserveWithWait("core", 1))).toEqual({
        allowed: false, waitMs: 12_000, reason: "secondary_cooldown",
      });
      await expect(provider.getRepoMetadata({ repo: "acme/tool" })).rejects.toMatchObject({ code: "rate_limited" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      now += 12_000;
      await expect(provider.searchRepos({ query: "retry after 429" })).rejects.toMatchObject({ code: "rate_limited" });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  });
});

describe("GitHubEvidenceProvider REST parity", () => {
  const SHA = "ABCDEF0123456789ABCDEF0123456789ABCDEF01";
  const LOWER_SHA = SHA.toLowerCase();

  it("short-circuits full commit SHAs in resolveRevision with zero HTTP calls and resolves HEAD / omitted refs", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/repos/acme/tool")) {
        return Response.json({ full_name: "acme/tool", owner: { login: "acme" }, name: "tool", default_branch: "trunk" });
      }
      if (url.endsWith("/repos/acme/tool/commits/trunk")) {
        return new Response(`${SHA}\n`, { status: 200 });
      }
      if (url.endsWith("/repos/acme/no-branch")) {
        return Response.json({ full_name: "acme/no-branch", owner: { login: "acme" }, name: "no-branch" });
      }
      if (url.endsWith("/repos/acme/broken/commits/main")) {
        return new Response("not a sha", { status: 200 });
      }
      return new Response("missing", { status: 500 });
    });

    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    expect(await provider.resolveRevision({ repo: "acme/tool", ref: SHA })).toEqual({
      sha: LOWER_SHA,
      ref: SHA,
      source: "provider",
    });
    expect(fetchImpl).not.toHaveBeenCalled();

    expect(await provider.resolveRevision({ repo: "acme/tool" })).toEqual({
      sha: LOWER_SHA,
      ref: "trunk",
      source: "provider",
    });
    expect(await provider.resolveRevision({ repo: "acme/tool", ref: "HEAD" })).toEqual({
      sha: LOWER_SHA,
      ref: "trunk",
      source: "provider",
    });
    expect(await provider.resolveRevision({ repo: "acme/no-branch" })).toMatchObject({
      unavailableReason: expect.stringContaining("default branch is unknown"),
    });
    expect(await provider.resolveRevision({ repo: "acme/broken", ref: "main" })).toMatchObject({
      unavailableReason: expect.stringContaining("40-character commit SHA"),
    });
    expect(await provider.resolveRevision({ repo: "acme/tool", ref: ".." })).toMatchObject({
      unavailableReason: expect.stringContaining("invalid"),
    });
  });

  it("auto-pins getFile reads, populates resolvedRevision and blob url, and validates paths", async () => {
    const body = "line 1\nline 2\n";
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/repos/acme/tool")) {
        return Response.json({ full_name: "acme/tool", owner: { login: "acme" }, name: "tool", default_branch: "main" });
      }
      if (url.endsWith("/repos/acme/tool/commits/main")) {
        return new Response(LOWER_SHA, { status: 200 });
      }
      if (url.endsWith(`/repos/acme/tool/contents/src/a%20b.ts?ref=${LOWER_SHA}`)) {
        return Response.json({
          path: "src/a b.ts",
          type: "file",
          sha: blobDigest(body),
          encoding: "base64",
          size: Buffer.byteLength(body),
          content: Buffer.from(body).toString("base64"),
        });
      }
      if (url.endsWith("/repos/acme/fail-ref/commits/main")) {
        return new Response("server error", { status: 500 });
      }
      return new Response("unexpected", { status: 404 });
    });

    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    const file = await provider.getFile({ repo: "acme/tool", path: "src/a b.ts" });
    expect(file).toMatchObject({
      provider: "github",
      repo: "acme/tool",
      path: "src/a b.ts",
      resolvedRevision: LOWER_SHA,
      readStatus: "complete",
      content: body,
      url: `https://github.com/acme/tool/blob/${LOWER_SHA}/src/a%20b.ts`,
    });

    for (const invalidPath of ["", ".", "src/../secret.ts", "/abs/path.ts"]) {
      const callsBefore = fetchImpl.mock.calls.length;
      const bad = await provider.getFile({ repo: "acme/tool", path: invalidPath, ref: LOWER_SHA });
      expect(bad).toMatchObject({ readStatus: "unavailable", unavailableReason: expect.stringContaining("repository file") });
      expect(fetchImpl.mock.calls.length).toBe(callsBefore);
    }

    const unpinned = await provider.getFile({ repo: "acme/fail-ref", path: "README.md", ref: "main" });
    expect(unpinned).toMatchObject({
      readStatus: "unavailable",
      unavailableReason: expect.stringContaining("GitHub revision resolution failed"),
    });

    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "");
    const unconfigured = new GitHubEvidenceProvider({ getGhToken: () => undefined });
    await expect(unconfigured.getFile({ repo: "acme/tool", path: "README.md", ref: LOWER_SHA })).rejects.toMatchObject({
      code: "provider_not_configured",
    });
  });

  it("requests text-match+json in searchCode and extracts deduplicated content snippets", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        total_count: 1, incomplete_results: true,
        items: [
          {
            repository: { full_name: "acme/tool", private: false },
            path: "src/index.ts",
            text_matches: [
              { property: "content", fragment: "const a = 1;" },
              { property: "path", fragment: "src/index.ts" },
              { property: "content", fragment: "const a = 1;" },
              { fragment: "const b = 2;" },
            ],
          },
        ],
      }),
    );

    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    const hits = await provider.searchCode([
      { id: "p1", kind: "high_precision", query: "const a", rationale: "r", expectedSignals: [] },
    ]);

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.github.com/search/code?q=const%20a&per_page=10",
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: "application/vnd.github.text-match+json" }),
      }),
    );
    expect(hits).toEqual([
      {
        repo: "acme/tool",
        path: "src/index.ts",
        probeId: "p1",
        snippet: "const a = 1;\n…\nconst b = 2;",
        truncated: true,
        visibility: "public",
      },
    ]);
  });

  it("appends language qualifier in searchRepos without duplicating an existing qualifier", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ items: [] }));
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });

    await provider.searchRepos({ query: "state machine", language: "TypeScript", maxResults: 5 });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      "https://api.github.com/search/repositories?q=state%20machine%20language%3ATypeScript&per_page=5",
      expect.anything(),
    );

    await provider.searchRepos({ query: "state machine language:rust", language: "TypeScript", maxResults: 5 });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://api.github.com/search/repositories?q=state%20machine%20language%3Arust&per_page=5",
      expect.anything(),
    );
  });

  it("fetches and normalizes getRepoTree entries and blob paths", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/repos/acme/tool/commits/main")) return new Response(LOWER_SHA, { status: 200 });
      if (url.endsWith(`/repos/acme/tool/git/trees/${LOWER_SHA}?recursive=1`)) {
        return Response.json({
          truncated: true,
          tree: [
            { path: "src", type: "tree", sha: "t1" },
            { path: "src/index.ts", type: "blob", sha: "b1", size: 42 },
            { path: "", type: "blob", sha: "ignored" },
            { path: "submodule", type: "commit", sha: "c1" },
          ],
        });
      }
      return new Response("missing", { status: 500 });
    });

    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    const tree = await provider.getRepoTree({ repo: "acme/tool", ref: "main" });
    expect(tree).toEqual({
      repo: "acme/tool",
      sha: LOWER_SHA,
      paths: ["src/index.ts"],
      entries: [
        { path: "src", type: "tree", sha: "t1" },
        { path: "src/index.ts", type: "blob", sha: "b1", size: 42 },
      ],
      truncated: true,
    });

    await expect(provider.getRepoTree({ repo: "acme/broken", ref: "main" })).rejects.toMatchObject({
      code: "incomplete_results",
    });
  });

  it("reads paginated pull requests with commit SHA consistency verification", async () => {
    const baseSha = "1".repeat(40);
    const headSha1 = "2".repeat(40);
    const headSha2 = "3".repeat(40);
    let prCall = 0;

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/repos/acme/tool/pulls/7")) {
        prCall += 1;
        // Simulate head SHA moving during attempt 1, then stabilizing on attempt 2.
        const currentHead = prCall === 1 ? headSha1 : headSha2;
        return Response.json({
          number: 7,
          title: "Improve parser",
          body: "Details",
          state: "closed",
          html_url: "https://github.com/acme/tool/pull/7",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-02T00:00:00Z",
          merged_at: "2026-01-02T01:00:00Z",
          base: { ref: "main", sha: baseSha },
          head: { ref: "feat", sha: currentHead },
          changed_files: 2,
        });
      }
      if (url.endsWith("/repos/acme/tool/pulls/7/files?per_page=100&page=1")) {
        return Response.json(
          [{ filename: "a.ts", status: "modified", additions: 3, deletions: 1, patch: "@@ -1 +1 @@" }],
          { headers: { Link: '<https://api.github.com/repos/acme/tool/pulls/7/files?per_page=100&page=2>; rel="next"' } },
        );
      }
      if (url.endsWith("/repos/acme/tool/pulls/7/files?per_page=100&page=2")) {
        return Response.json(
          [{ filename: "b.ts", previous_filename: "old-b.ts", status: "renamed", additions: 0, deletions: 0 }],
        );
      }
      return new Response("unexpected", { status: 404 });
    });

    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    const pr = await provider.getPullRequest({ repo: "acme/tool", number: 7 });
    expect(pr).toEqual({
      repo: "acme/tool",
      number: 7,
      title: "Improve parser",
      state: "closed",
      url: "https://github.com/acme/tool/pull/7",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
      mergedAt: "2026-01-02T01:00:00Z",
      body: "Details",
      baseRef: "main",
      headRef: "feat",
      baseSha,
      headSha: headSha2,
      files: [
        { path: "a.ts", previousPath: undefined, status: "modified", additions: 3, deletions: 1, patch: "@@ -1 +1 @@" },
        { path: "b.ts", previousPath: "old-b.ts", status: "renamed", additions: 0, deletions: 0, patch: undefined },
      ],
    });
    expect(prCall).toBe(4);

    await expect(provider.getPullRequest({ repo: "acme/tool", number: 0 })).rejects.toMatchObject({
      code: "access_denied",
    });

    // Reject if changed_files disagrees with returned file count.
    const mismatchProvider = new GitHubEvidenceProvider({
      token: "token",
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/pulls/8")) {
          return Response.json({
            number: 8,
            title: "Mismatch",
            state: "open",
            html_url: "https://github.com/acme/tool/pull/8",
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-02T00:00:00Z",
            base: { ref: "main", sha: baseSha },
            head: { ref: "feat", sha: headSha1 },
            changed_files: 3,
          });
        }
        return Response.json([{ filename: "only-one.ts", status: "added", additions: 1, deletions: 0 }]);
      },
    });
    await expect(mismatchProvider.getPullRequest({ repo: "acme/tool", number: 8 })).rejects.toMatchObject({
      code: "incomplete_results",
    });
  });

  it("rejects dereferenced symlinks whose git blob SHA mismatches metadata before pinning resolvedRevision", async () => {
    const symlinkTargetBytes = Buffer.from("Release notes body from symlink target\n");
    const wrongBlobSha = "5".repeat(40);
    const matchingContent = "Real tracked README content\n";
    const matchingBytes = Buffer.from(matchingContent);
    const matchingSha = createHash("sha1").update(`blob ${matchingBytes.length}\0`).update(matchingBytes).digest("hex");

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/contents/RelNotes")) {
        return Response.json({
          type: "file",
          path: "RelNotes",
          sha: wrongBlobSha,
          size: symlinkTargetBytes.length,
          encoding: "base64",
          target: null,
          content: symlinkTargetBytes.toString("base64"),
        });
      }
      if (url.includes("/contents/README.md")) {
        return Response.json({
          type: "file",
          path: "README.md",
          sha: matchingSha,
          size: matchingBytes.length,
          encoding: "base64",
          target: null,
          content: matchingBytes.toString("base64"),
        });
      }
      return new Response("unexpected", { status: 404 });
    });

    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    const symlinkRead = await provider.getFile({ repo: "acme/tool", path: "RelNotes", ref: LOWER_SHA });
    expect(symlinkRead.readStatus).toBe("unavailable");
    expect(symlinkRead.resolvedRevision).toBeUndefined();
    expect(symlinkRead.content).toBeUndefined();
    expect(symlinkRead.unavailableReason).toContain("blob SHA");

    const validRead = await provider.getFile({ repo: "acme/tool", path: "README.md", ref: LOWER_SHA });
    expect(validRead).toMatchObject({
      readStatus: "complete",
      resolvedRevision: LOWER_SHA,
      content: matchingContent,
    });
  });

  it("rejects REST getFile when blob SHA is missing or malformed and blocks empty repo issue search", async () => {
    const content = "export const ok = true;\n";
    const bytes = Buffer.from(content);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/contents/missing-sha.ts")) {
        return Response.json({ type: "file", path: "missing-sha.ts", size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
      }
      if (url.includes("/contents/bad-sha.ts")) {
        return Response.json({ type: "file", path: "bad-sha.ts", sha: "not-a-sha", size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
      }
      return new Response("unexpected", { status: 404 });
    });
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });

    for (const badPath of ["missing-sha.ts", "bad-sha.ts"]) {
      const read = await provider.getFile({ repo: "acme/tool", path: badPath, ref: LOWER_SHA });
      expect(read.readStatus).toBe("unavailable");
      expect(read.resolvedRevision).toBeUndefined();
      expect(read.content).toBeUndefined();
      expect(read.unavailableReason).toContain("blob SHA");
    }

    const callsBefore = fetchImpl.mock.calls.length;
    await expect(provider.searchIssues({ query: "bug", repo: "", maxResults: 5 })).rejects.toMatchObject({ code: "access_denied" });
    expect(fetchImpl.mock.calls.length).toBe(callsBefore);
  });

  it("validates owner/name syntax across all repo-scoped methods before issuing requests", async () => {
    const fetchImpl = vi.fn(async () => new Response("should not be called", { status: 500 }));
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });

    for (const badRepo of ["../evil/repo", "acme/tool?x=1", "acme/tool#frag", "acme/..", "single"]) {
      await expect(provider.resolveRevision({ repo: badRepo, ref: LOWER_SHA })).rejects.toMatchObject({ code: "access_denied" });
      await expect(provider.getFile({ repo: badRepo, path: "README.md", ref: LOWER_SHA })).rejects.toMatchObject({ code: "access_denied" });
      await expect(provider.getRepoTree({ repo: badRepo, ref: LOWER_SHA })).rejects.toMatchObject({ code: "access_denied" });
      await expect(provider.getRepoMetadata({ repo: badRepo })).rejects.toMatchObject({ code: "access_denied" });
      await expect(provider.getIssue({ repo: badRepo, number: 1 })).rejects.toMatchObject({ code: "access_denied" });
      await expect(provider.searchIssues({ query: "bug", repo: badRepo, maxResults: 5 })).rejects.toMatchObject({ code: "access_denied" });
      await expect(provider.getPullRequest({ repo: badRepo, number: 1 })).rejects.toMatchObject({ code: "access_denied" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("preserves rate_limited and access_denied errors in getRepoTree when ref is omitted", async () => {
    const rateLimited = new GitHubEvidenceProvider({
      token: "token",
      fetchImpl: async () => new Response("slow down", { status: 429, headers: { "Retry-After": "10" } }),
    });
    await expect(rateLimited.getRepoTree({ repo: "acme/tool" })).rejects.toMatchObject({ code: "rate_limited" });

    const denied = new GitHubEvidenceProvider({
      token: "token",
      fetchImpl: async () => new Response("not found", { status: 404 }),
    });
    await expect(denied.getRepoTree({ repo: "acme/private" })).rejects.toMatchObject({ code: "access_denied" });
  });

  it("marks searchCode results truncated when total_count exceeds returned items", async () => {
    const provider = new GitHubEvidenceProvider({
      token: "token",
      fetchImpl: async () =>
        Response.json({
          total_count: 50,
          incomplete_results: false,
          items: [{ repository: { full_name: "acme/tool", private: false }, path: "src/index.ts" }],
        }),
    });
    const hits = await provider.searchCode([
      { id: "p1", kind: "high_precision", query: "needle", rationale: "r", expectedSignals: [] },
    ], { limit: 1 });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.truncated).toBe(true);
  });

  it("reads >1 MiB files via raw+json and falls back to git/blobs while enforcing blob SHA and size limits", async () => {
    const bigBody = "x".repeat(1024 * 1024 + 16);
    const bigBytes = Buffer.from(bigBody, "utf8");
    const bigSha = createHash("sha1").update(`blob ${bigBytes.length}\0`).update(bigBytes).digest("hex");
    const endpoints: string[] = [];

    const provider = new GitHubEvidenceProvider({
      token: "token",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const accept = new Headers(init?.headers).get("Accept") ?? "";
        endpoints.push(`${url} [${accept}]`);
        if (url.includes("/contents/raw-ok.txt")) {
          if (accept === "application/vnd.github.raw+json") {
            return new Response(bigBytes, { status: 200, headers: { "Content-Type": "application/octet-stream" } });
          }
          return Response.json({ type: "file", path: "raw-ok.txt", encoding: "none", size: bigBytes.length, sha: bigSha });
        }
        if (url.includes("/contents/blob-fallback.json")) {
          if (accept === "application/vnd.github.raw+json") {
            return new Response("unsupported", { status: 415 });
          }
          return Response.json({ type: "file", path: "blob-fallback.json", encoding: "none", size: bigBytes.length, sha: bigSha });
        }
        if (url.endsWith(`/repos/acme/tool/git/blobs/${bigSha}`)) {
          return Response.json({ sha: bigSha, encoding: "base64", content: bigBytes.toString("base64") });
        }
        if (url.includes("/contents/oversized.bin")) {
          return Response.json({ message: "too_large", errors: [{ code: "too_large" }] }, { status: 403 });
        }
        return new Response("unexpected", { status: 404 });
      },
    });

    const rawFile = await provider.getFile({ repo: "acme/tool", path: "raw-ok.txt", ref: LOWER_SHA, maxBytes: 128 });
    expect(rawFile).toMatchObject({
      readStatus: "partial",
      resolvedRevision: LOWER_SHA,
      byteLength: bigBytes.length,
      content: "x".repeat(128),
    });

    const blobFile = await provider.getFile({ repo: "acme/tool", path: "blob-fallback.json", ref: LOWER_SHA, maxBytes: 64 });
    expect(blobFile).toMatchObject({
      readStatus: "partial",
      resolvedRevision: LOWER_SHA,
      byteLength: bigBytes.length,
      content: "x".repeat(64),
    });
    expect(endpoints.some((entry) => entry.includes(`/git/blobs/${bigSha}`))).toBe(true);

    const oversized = await provider.getFile({ repo: "acme/tool", path: "oversized.bin", ref: LOWER_SHA });
    expect(oversized).toMatchObject({
      readStatus: "unavailable",
      unavailableReason: expect.stringContaining("100 MiB"),
    });
    expect(oversized.resolvedRevision).toBeUndefined();
  });

  it("extracts non-empty language metadata and omits null or blank language", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/repos/acme/py")) {
        return Response.json({ full_name: "acme/py", owner: { login: "acme" }, name: "py", language: "Python" });
      }
      if (url.endsWith("/repos/acme/blank")) {
        return Response.json({ full_name: "acme/blank", owner: { login: "acme" }, name: "blank", language: null });
      }
      return new Response("missing", { status: 404 });
    });
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    expect((await provider.getRepoMetadata({ repo: "acme/py" })).language).toBe("Python");
    expect((await provider.getRepoMetadata({ repo: "acme/blank" })).language).toBeUndefined();
  });

  it("distinguishes confirmed public-repo 404s from access_denied in REST getFile", async () => {
    for (const repoMeta of [
      { full_name: "acme/tool", owner: { login: "acme" }, name: "tool", private: false },
      { full_name: "acme/tool", owner: { login: "acme" }, name: "tool", private: false, visibility: "public" },
    ]) {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/contents/missing/file.ts")) {
          return Response.json({ message: "Not Found" }, { status: 404 });
        }
        if (url.endsWith("/repos/acme/tool")) {
          return Response.json(repoMeta, { status: 200 });
        }
        if (url.endsWith(`/repos/acme/tool/commits/${LOWER_SHA}`)) {
          return new Response(LOWER_SHA, { status: 200 });
        }
        return new Response("unexpected", { status: 500 });
      });
      const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
      const file = await provider.getFile({ repo: "acme/tool", path: "missing/file.ts", ref: LOWER_SHA });
      expect(file).toMatchObject({
        provider: "github",
        repo: "acme/tool",
        path: "missing/file.ts",
        ref: LOWER_SHA,
        readStatus: "unavailable",
        errorKind: "not_found",
        unavailableReason: "File not found in public repository (HTTP 404): missing/file.ts.",
      });
      expect(file.unavailableReason).not.toMatch(/denied access/i);
      expect(file.resolvedRevision).toBeUndefined();
      expect(file.content).toBeUndefined();
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    }
  });

  it("does not fall back to git blobs when REST raw Contents returns 403 or 404", async () => {
    const bigBytes = Buffer.from("x".repeat(1024 * 1024 + 1));
    const bigSha = blobDigest(bigBytes);
    for (const status of [403, 404] as const) {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const accept = new Headers(init?.headers).get("Accept");
        if (url.includes("/contents/secret.bin")) {
          if (accept === "application/vnd.github.raw+json") {
            return Response.json({ message: "Denied" }, { status, headers: { "X-RateLimit-Remaining": "50" } });
          }
          return Response.json({ type: "file", path: "secret.bin", encoding: "none", size: bigBytes.length, sha: bigSha });
        }
        return new Response("unexpected", { status: 500 });
      });
      const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
      await expect(provider.getFile({ repo: "acme/tool", path: "secret.bin", ref: LOWER_SHA })).rejects.toMatchObject({
        code: "access_denied",
        recoverable: false,
      });
      expect(fetchImpl.mock.calls.some(([url]) => String(url).includes("/git/blobs/"))).toBe(false);
    }
  });

  it("fails closed with access_denied on REST 404 for unknown SHA, missing branch, or renamed canonical slug", async () => {
    const unknownSha = "f".repeat(40);
    const shaFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/contents/missing.ts")) return Response.json({ message: "Not Found" }, { status: 404 });
      if (url.endsWith("/repos/acme/tool")) {
        return Response.json({ full_name: "acme/tool", owner: { login: "acme" }, name: "tool", private: false, visibility: "public" });
      }
      if (url.endsWith(`/repos/acme/tool/commits/${unknownSha}`)) {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      return new Response("unexpected", { status: 500 });
    });
    await expect(new GitHubEvidenceProvider({ token: "token", fetchImpl: shaFetch }).getFile({
      repo: "acme/tool", path: "missing.ts", ref: unknownSha,
    })).rejects.toMatchObject({ code: "access_denied", recoverable: false });

    const branchFetch = vi.fn(async () => Response.json({ message: "Not Found" }, { status: 404 }));
    await expect(new GitHubEvidenceProvider({ token: "token", fetchImpl: branchFetch }).getFile({
      repo: "acme/tool", path: "missing.ts", ref: "missing-branch",
    })).rejects.toMatchObject({ code: "access_denied", recoverable: false });

    const renameFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/contents/missing.ts")) return Response.json({ message: "Not Found" }, { status: 404 });
      if (url.endsWith("/repos/acme/tool")) {
        return Response.json({ full_name: "acme/renamed-tool", owner: { login: "acme" }, name: "renamed-tool", private: false, visibility: "public" });
      }
      return new Response("unexpected", { status: 500 });
    });
    const tracked = trackRepoVisibility(new GitHubEvidenceProvider({ token: "token", fetchImpl: renameFetch }));
    await expect(tracked.provider.getFile({
      repo: "acme/tool", path: "missing.ts", ref: LOWER_SHA,
    })).rejects.toMatchObject({ code: "access_denied", recoverable: false });
    expect(tracked.visibility.get("acme/tool")).toBe("unknown");
  });

  it.each([401, 403])("rethrows access_denied for HTTP %s in REST getFile without falling back to metadata lookup", async (status) => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ message: "Denied" }, { status, headers: { "X-RateLimit-Remaining": "50" } }),
    );
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    await expect(provider.getFile({ repo: "acme/tool", path: "secret.ts", ref: LOWER_SHA })).rejects.toMatchObject({
      code: "access_denied",
      recoverable: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    { private: true },
    { visibility: "private" },
    { visibility: "internal" },
  ])("fails closed with access_denied when a non-public repo (%j) returns 404 in REST getFile", async (flags) => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/contents/missing.ts")) return Response.json({ message: "Not Found" }, { status: 404 });
      if (url.endsWith("/repos/acme/tool")) {
        return Response.json({ full_name: "acme/tool", owner: { login: "acme" }, name: "tool", ...flags });
      }
      return new Response("unexpected", { status: 500 });
    });
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    await expect(provider.getFile({ repo: "acme/tool", path: "missing.ts", ref: LOWER_SHA })).rejects.toMatchObject({
      code: "access_denied",
      recoverable: false,
    });
  });

  it.each([
    ["404", () => Response.json({ message: "Not Found" }, { status: 404 })],
    ["500", () => Response.json({ message: "Server Error" }, { status: 500 })],
    ["401", () => Response.json({ message: "Unauthorized" }, { status: 401 })],
    ["403", () => Response.json({ message: "Forbidden" }, { status: 403, headers: { "X-RateLimit-Remaining": "50" } })],
    ["malformed JSON", () => new Response("not-json", { status: 200, headers: { "Content-Type": "application/json" } })],
    ["missing visibility flags", () => Response.json({ full_name: "acme/tool", owner: { login: "acme" }, name: "tool" })],
  ] as const)("fails closed with access_denied when REST repo visibility is unknown (%s) on 404", async (_label, makeMetaResponse) => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/contents/missing.ts")) return Response.json({ message: "Not Found" }, { status: 404 });
      if (url.endsWith("/repos/acme/tool")) return makeMetaResponse();
      return new Response("unexpected", { status: 500 });
    });
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    await expect(provider.getFile({ repo: "acme/tool", path: "missing.ts", ref: LOWER_SHA })).rejects.toMatchObject({
      code: "access_denied",
      recoverable: false,
    });
  });

  it("performs a live uncached visibility check on 404 and blocks subsequent cache persistence after flip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-rest-flip-"));
    scratchDirs.push(dir);
    const db = openResearchDb({ rootDir: dir });
    try {
      const cache = new SqliteCacheStore(db);
      const quota = new SqliteQuotaCoordinator(db);
      const secretBody = "private rest content";
      const secretSha = blobDigest(secretBody);
      let repoMetaCalls = 0;
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/repos/acme/tool")) {
          repoMetaCalls += 1;
          return Response.json(
            repoMetaCalls === 1
              ? { full_name: "acme/tool", owner: { login: "acme" }, name: "tool", private: false, visibility: "public" }
              : { full_name: "acme/tool", owner: { login: "acme" }, name: "tool", private: true, visibility: "private" },
          );
        }
        if (url.includes("/contents/missing.ts")) {
          return Response.json({ message: "Not Found" }, { status: 404 });
        }
        if (url.includes(`/contents/secret.ts?ref=${LOWER_SHA}`)) {
          return Response.json({
            path: "secret.ts",
            type: "file",
            sha: secretSha,
            encoding: "base64",
            size: Buffer.byteLength(secretBody),
            content: Buffer.from(secretBody).toString("base64"),
          });
        }
        return new Response("unexpected", { status: 500 });
      });
      const raw = new GitHubEvidenceProvider({ token: "token", fetchImpl, quota });
      const wrapped = new CachedEvidenceProvider(raw, cache, quota, { metadataTtlMs: 60_000 });
      const tracked = trackRepoVisibility(wrapped);

      expect((await tracked.provider.getRepoMetadata({ repo: "acme/tool" })).visibility).toBe("public");
      expect((await tracked.provider.getRepoMetadata({ repo: "acme/tool" })).visibility).toBe("public");
      expect(tracked.visibility.get("acme/tool")).toBe("public");
      expect(repoMetaCalls).toBe(1);

      await expect(tracked.provider.getFile({ repo: "acme/tool", path: "missing.ts", ref: LOWER_SHA })).rejects.toMatchObject({
        code: "access_denied",
        recoverable: false,
      });
      expect(repoMetaCalls).toBe(2);
      expect(tracked.visibility.get("acme/tool")).toBe("private");

      const secretRead = await tracked.provider.getFile({ repo: "acme/tool", path: "secret.ts", ref: LOWER_SHA });
      expect(secretRead.content).toBe(secretBody);
      expect(await Effect.runPromise(cache.getPublicBlob("acme/tool", secretSha))).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it.each([
    ["429", () => new Response("slow down", { status: 429, headers: { "Retry-After": "7" } })],
    ["secondary 403", () => Response.json({ message: "You have exceeded a secondary rate limit." }, { status: 403, headers: { "X-RateLimit-Remaining": "9" } })],
    ["primary 403 remaining=0", () => Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "X-RateLimit-Remaining": "0" } })],
  ] as const)("propagates rate_limited when REST metadata check during 404 is throttled (%s)", async (_label, makeThrottleResponse) => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/contents/missing.ts")) return Response.json({ message: "Not Found" }, { status: 404 });
      if (url.endsWith("/repos/acme/tool")) return makeThrottleResponse();
      return new Response("unexpected", { status: 500 });
    });
    const provider = new GitHubEvidenceProvider({ token: "token", fetchImpl });
    await expect(provider.getFile({ repo: "acme/tool", path: "missing.ts", ref: LOWER_SHA })).rejects.toMatchObject({
      code: "rate_limited",
    });
  });

  it("treats a denied 403 commit probe as unknown visibility and blocks subsequent SQLite cache persistence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-rest-commit-403-"));
    scratchDirs.push(dir);
    const db = openResearchDb({ rootDir: dir });
    try {
      const cache = new SqliteCacheStore(db);
      const quota = new SqliteQuotaCoordinator(db);
      const secretBody = "sensitive authenticated source";
      const secretSha = blobDigest(secretBody);
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/repos/acme/tool")) {
          return Response.json({
            full_name: "acme/tool",
            owner: { login: "acme" },
            name: "tool",
            private: false,
            visibility: "public",
          });
        }
        if (url.includes("/contents/missing.ts")) {
          return Response.json({ message: "Not Found" }, { status: 404 });
        }
        if (url.endsWith(`/repos/acme/tool/commits/${LOWER_SHA}`)) {
          return Response.json({ message: "Forbidden" }, { status: 403, headers: { "X-RateLimit-Remaining": "50" } });
        }
        if (url.includes(`/contents/secret.ts?ref=${LOWER_SHA}`)) {
          return Response.json({
            path: "secret.ts",
            type: "file",
            sha: secretSha,
            encoding: "base64",
            size: Buffer.byteLength(secretBody),
            content: Buffer.from(secretBody).toString("base64"),
          });
        }
        return new Response("unexpected", { status: 500 });
      });
      const raw = new GitHubEvidenceProvider({ token: "token", fetchImpl, quota });
      const wrapped = new CachedEvidenceProvider(raw, cache, quota, { metadataTtlMs: 60_000 });
      const tracked = trackRepoVisibility(wrapped);

      expect((await tracked.provider.getRepoMetadata({ repo: "acme/tool" })).visibility).toBe("public");
      expect(tracked.visibility.get("acme/tool")).toBe("public");

      await expect(tracked.provider.getFile({ repo: "acme/tool", path: "missing.ts", ref: LOWER_SHA })).rejects.toMatchObject({
        code: "access_denied",
        recoverable: false,
      });
      expect(tracked.visibility.get("acme/tool")).toBe("unknown");

      const read = await tracked.provider.getFile({ repo: "acme/tool", path: "secret.ts", ref: LOWER_SHA });
      expect(read.content).toBe(secretBody);
      expect(await Effect.runPromise(cache.getPublicBlob("acme/tool", secretSha))).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("propagates confirmed public visibility from REST 404 results and strips unexpected not_found content", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-rest-404-public-"));
    scratchDirs.push(dir);
    const db = openResearchDb({ rootDir: dir });
    try {
      const cache = new SqliteCacheStore(db);
      const quota = new SqliteQuotaCoordinator(db);
      const publicBody = "export const ok = true;\n";
      const publicSha = blobDigest(publicBody);
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/contents/missing.ts")) {
          return Response.json({ message: "Not Found" }, { status: 404 });
        }
        if (url.endsWith("/repos/acme/tool")) {
          return Response.json({
            full_name: "acme/tool",
            owner: { login: "acme" },
            name: "tool",
            private: false,
            visibility: "public",
          });
        }
        if (url.endsWith(`/repos/acme/tool/commits/${LOWER_SHA}`)) {
          return new Response(LOWER_SHA, { status: 200 });
        }
        if (url.includes(`/contents/src/ok.ts?ref=${LOWER_SHA}`)) {
          return Response.json({
            path: "src/ok.ts",
            type: "file",
            sha: publicSha,
            encoding: "base64",
            size: Buffer.byteLength(publicBody),
            content: Buffer.from(publicBody).toString("base64"),
          });
        }
        return new Response("unexpected", { status: 500 });
      });
      const raw = new GitHubEvidenceProvider({ token: "token", fetchImpl, quota });
      const wrapped = new CachedEvidenceProvider(raw, cache, quota, { metadataTtlMs: 60_000 });
      const tracked = trackRepoVisibility(wrapped);

      const missing = await tracked.provider.getFile({ repo: "acme/tool", path: "missing.ts", ref: LOWER_SHA });
      expect(missing).toMatchObject({ errorKind: "not_found", readStatus: "unavailable" });
      expect(tracked.visibility.get("acme/tool")).toBe("public");

      const okRead = await tracked.provider.getFile({ repo: "acme/tool", path: "src/ok.ts", ref: LOWER_SHA });
      expect(okRead.content).toBe(publicBody);
      expect(await Effect.runPromise(cache.getPublicBlob("acme/tool", publicSha))).toBeDefined();

      // Strip any malformed content on errorKind: "not_found" at both CachedEvidenceProvider and gh.getFile boundaries,
      // while preserving OBSERVED_REPO_VISIBILITY markers on the returned object.
      const malformedProvider = {
        name: "github" as const,
        searchCapabilities: raw.searchCapabilities.bind(raw),
        searchCode: async () => [],
        searchRepos: async () => [],
        getRepoMetadata: async () => ({ repo: "acme/tool", owner: "acme", name: "tool", visibility: "public" as const }),
        getFile: async () => markObservedRepoVisibility({
          provider: "github" as const,
          repo: "acme/tool",
          path: "missing.ts",
          readStatus: "unavailable" as const,
          errorKind: "not_found" as const,
          content: "unexpected leaked bytes",
        }, { repo: "acme/tool", canonicalRepo: "acme/tool", visibility: "public" }),
      } as unknown as ConstructorParameters<typeof CachedEvidenceProvider>[0];
      const wrappedMalformed = new CachedEvidenceProvider(malformedProvider, cache, quota);
      const cachedMissing = await wrappedMalformed.getFile({ repo: "acme/tool", path: "missing.ts", ref: LOWER_SHA });
      expect("content" in cachedMissing).toBe(false);
      expect(readObservedRepoVisibility(cachedMissing)).toMatchObject({ visibility: "public" });

      const capOut = await Effect.runPromise(
        getFileCapability.handler({ repo: "acme/tool", path: "missing.ts", ref: LOWER_SHA }).pipe(
          Effect.provideService(EvidenceProviderPort, malformedProvider),
          Effect.provideService(ResearchRuntimePort, {} as never),
        ),
      );
      expect("content" in capOut).toBe(false);
      expect(readObservedRepoVisibility(capOut)).toMatchObject({ visibility: "public" });
    } finally {
      db.close();
    }
  });

  it("invalidates public visibility on throttled 429 verification probes and fails closed on unrecognized visibility values", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-rest-429-unknown-"));
    scratchDirs.push(dir);
    const db = openResearchDb({ rootDir: dir });
    try {
      let clock = 1_000;
      const cache = new SqliteCacheStore(db, { now: () => clock });
      const quota = new SqliteQuotaCoordinator(db, { now: () => clock });
      const secretBody = "secret after 429";
      const secretSha = blobDigest(secretBody);
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/repos/acme/tool")) {
          return Response.json({ full_name: "acme/tool", owner: { login: "acme" }, name: "tool", private: false, visibility: "public" });
        }
        if (url.includes("/contents/missing.ts")) {
          return Response.json({ message: "Not Found" }, { status: 404 });
        }
        if (url.endsWith(`/repos/acme/tool/commits/${LOWER_SHA}`)) {
          return new Response("rate limited", { status: 429, headers: { "Retry-After": "1" } });
        }
        if (url.includes(`/contents/secret.ts?ref=${LOWER_SHA}`)) {
          return Response.json({
            path: "secret.ts", type: "file", sha: secretSha, encoding: "base64",
            size: Buffer.byteLength(secretBody), content: Buffer.from(secretBody).toString("base64"),
          });
        }
        return new Response("unexpected", { status: 500 });
      });
      const raw = new GitHubEvidenceProvider({ token: "token", fetchImpl, quota, now: () => new Date(clock) });
      const wrapped = new CachedEvidenceProvider(raw, cache, quota, { metadataTtlMs: 60_000 });
      const tracked = trackRepoVisibility(wrapped);

      expect((await tracked.provider.getRepoMetadata({ repo: "acme/tool" })).visibility).toBe("public");
      await expect(tracked.provider.getFile({ repo: "acme/tool", path: "missing.ts", ref: LOWER_SHA })).rejects.toMatchObject({
        code: "rate_limited",
      });
      expect(tracked.visibility.get("acme/tool")).toBe("unknown");

      clock += 5_000;
      const uncached = await tracked.provider.getFile({ repo: "acme/tool", path: "secret.ts", ref: LOWER_SHA });
      expect(uncached.content).toBe(secretBody);
      expect(await Effect.runPromise(cache.getPublicBlob("acme/tool", secretSha))).toBeUndefined();

      const unexpectedFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/contents/missing.ts")) return Response.json({ message: "Not Found" }, { status: 404 });
        if (url.endsWith("/repos/acme/tool")) {
          return Response.json({ full_name: "acme/tool", owner: { login: "acme" }, name: "tool", private: false, visibility: "unexpected" });
        }
        return new Response("unexpected", { status: 500 });
      });
      await expect(new GitHubEvidenceProvider({ token: "token", fetchImpl: unexpectedFetch }).getFile({
        repo: "acme/tool", path: "missing.ts", ref: LOWER_SHA,
      })).rejects.toMatchObject({ code: "access_denied", recoverable: false });
    } finally {
      db.close();
    }
  });
});

it.each(["legacy empty", "legacy positive", "wire"] as const)("replays %s SQLite code-search entries with bounded receipts", async (scenario) => {
  const dir = mkdtempSync(join(tmpdir(), "rest-code-search-"));
  scratchDirs.push(dir);
  const db = openResearchDb({ rootDir: dir });
  try {
    const cache = new SqliteCacheStore(db);
    const quota = new SqliteQuotaCoordinator(db);
    const repo = "example/project";
    const path = "src/index.ts";
    const probe: SearchProbe = {
      id: "search-id", kind: "high_precision", rationale: "", expectedSignals: [],
      query: "ExampleFeature path:src filename:index.ts",
      codeScope: { text: "ExampleFeature", qualifiers: [{ name: "path", value: "src" }, { name: "filename", value: "index.ts" }], exactPath: path },
    };
    const fetchImpl = vi.fn(async () => Response.json({
      total_count: 2, incomplete_results: false, items: [path, "old/index.ts"].map((path) => ({
        path, repository: { full_name: repo, private: false },
      })),
    }));
    const raw = new GitHubEvidenceProvider({ fetchImpl, quota, token: "fixture" });
    const provider = new CachedEvidenceProvider(raw, cache, quota);
    if (scenario === "wire") {
      const wire = await provider.searchCode([probe]);
      expect(wire.map(({ path }) => path)).toEqual([path]);
      expect(searchReceipt(wire, probe.id)).toMatchObject({ httpStatus: 200, requestCount: 1, complete: true, rawCount: 2 });
    } else {
      const key = hashSearchCacheKey([raw.name, quota.authScopeHash, "code_search", [probe]]);
      await Effect.runPromise(cache.putSearch(key, {
        value: scenario === "legacy empty" ? [] : [{ repo, path, probeId: probe.id, visibility: "public" }],
        expiresAt: cache.now() + 60_000,
      }, { resource: "code_search", repoIsPrivate: false }));
    }
    const tracked = trackRepoVisibility(provider);
    const rows = await tracked.provider.searchCode([probe]);
    const count = scenario === "legacy empty" ? 0 : 1;
    expect(rows).toHaveLength(count);
    const receipt = searchReceipt(rows, probe.id);
    expect(receipt).toMatchObject({ requestCount: 0, cache: "fresh", publicLeadCount: count });
    if (scenario === "wire") {
      expect(receipt).toMatchObject({ sourceHttpStatus: 200, rawCount: 2, complete: true });
      expect(fetchImpl).toHaveBeenCalledOnce();
    } else {
      expect(receipt).not.toHaveProperty("complete");
      expect(fetchImpl).not.toHaveBeenCalled();
    }
    expect(tracked.visibility.get(repo)).toBeUndefined();
  } finally {
    db.close();
  }
});
