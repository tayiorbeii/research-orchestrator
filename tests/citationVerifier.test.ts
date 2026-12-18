import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createGitBlobSnapshot,
  createProviderFileSnapshot,
  hashSourceExcerpt,
  verifyAnchorsAgainstSnapshots,
  verifyCitation,
  type CitationClaim,
  type VerifiedFileSnapshot,
} from "../src/core/citations/verifyCitations.js";
import type { EvidenceAnchor } from "../src/core/ports/EvidenceProvider.js";

const sha = "a".repeat(40);
const content = "line one\r\n  quoted()\r\nline three\r\n";
const blobOid = (text: string) => {
  const bytes = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
};
const snapshot: VerifiedFileSnapshot = createProviderFileSnapshot({
  provider: "github",
  repo: "example/proof",
  path: "src/example.ts",
  resolvedRevision: sha,
  readStatus: "complete",
  content,
})!;
const snapshots = new Map([[snapshot.path, snapshot]]);
const claim: CitationClaim = {
  repo: snapshot.repo,
  sha,
  path: snapshot.path,
  startLine: 2,
  endLine: 3,
  expectedText: "quoted()",
};

describe("verifyCitation", () => {
  it.each([undefined, "main", "a".repeat(39), "x".repeat(40)])("rejects non-commit claims (%s)", (ref) => {
    expect(verifyCitation({ ...claim, sha: ref }, snapshots)).toMatchObject({
      verified: false, mismatchReason: expect.stringContaining("40-character"),
    });
  });

  it("requires a trusted commit-backed snapshot for the same repository, revision and path", () => {
    const forged = { repo: snapshot.repo, sha, path: snapshot.path, content } as unknown as VerifiedFileSnapshot;
    const spreadCopy = { ...snapshot } as unknown as VerifiedFileSnapshot;
    expect(verifyCitation(claim, new Map([[snapshot.path, forged]])).mismatchReason).toContain("trusted");
    expect(verifyCitation(claim, new Map([[snapshot.path, spreadCopy]])).mismatchReason).toContain("trusted");
    expect(createProviderFileSnapshot({ provider: "github", repo: snapshot.repo, path: snapshot.path, resolvedRevision: "main", readStatus: "complete", content })).toBeUndefined();
    expect(createProviderFileSnapshot({ provider: "github", repo: snapshot.repo, path: snapshot.path, resolvedRevision: sha, readStatus: "partial", content })).toBeUndefined();
    expect(() => createGitBlobSnapshot({ repo: snapshot.repo, sha, path: snapshot.path, content: "edited\n", gitBlobOid: blobOid(content) })).toThrow("OID");
    const gitSnapshot = createGitBlobSnapshot({ repo: snapshot.repo, sha, path: snapshot.path, content, gitBlobOid: blobOid(content) });
    expect(verifyCitation(claim, new Map([[snapshot.path, gitSnapshot]])).verified).toBe(true);
    expect(verifyCitation({ ...claim, sha: "b".repeat(40) }, snapshots).mismatchReason).toContain("SHA does not match");
    expect(verifyCitation({ ...claim, repo: "example/other" }, snapshots).mismatchReason).toContain("repository");
    expect(verifyCitation({ ...claim, path: "missing.ts" }, snapshots).mismatchReason).toContain("missing");
    const mismatchedPath = createProviderFileSnapshot({
      provider: "github", repo: snapshot.repo, path: "other.ts", resolvedRevision: sha, readStatus: "complete", content,
    })!;
    expect(verifyCitation(claim, new Map([[snapshot.path, mismatchedPath]])).verified).toBe(false);
  });

  it.each([[0, 1], [-1, 3], [2, 1], [2, 4], [1.5, 2], [1, NaN]])(
    "rejects invalid line ranges (%s, %s)",
    (startLine, endLine) => {
      expect(verifyCitation({ ...claim, startLine, endLine }, snapshots).mismatchReason).toContain("line range");
    },
  );

  it("requires an expected quotation or digest alongside exact normalized checks", () => {
    const bare = verifyCitation({ repo: snapshot.repo, sha, path: snapshot.path, startLine: 2, endLine: 3 }, snapshots);
    expect(bare).toMatchObject({ verified: false, actualExcerpt: "  quoted()\nline three", mismatchReason: expect.stringContaining("expected quotation") });
    const actualExcerpt = "  quoted()\nline three";
    const contentHash = hashSourceExcerpt(actualExcerpt);
    expect(verifyCitation({
      ...claim, sha: sha.toUpperCase(), expectedText: "quoted()\r\nline three", expectedContentHash: `sha256:${contentHash}`,
    }, snapshots)).toMatchObject({ verified: true, actualExcerpt, contentHash, startLine: 2, endLine: 3 });
    expect(verifyCitation({ repo: snapshot.repo, sha, path: snapshot.path, startLine: 2, endLine: 3, expectedContentHash: contentHash }, snapshots).verified).toBe(true);
    expect(verifyCitation({ ...claim, expectedContentHash: "0".repeat(64) }, snapshots).mismatchReason).toContain("content hash");
    expect(verifyCitation({ ...claim, expectedText: "Quoted()" }, snapshots).mismatchReason).toContain("text");
    expect(verifyCitation({ ...claim, expectedText: "quoted() line three" }, snapshots).verified).toBe(false);
    expect(verifyCitation({ ...claim, expectedText: " " }, snapshots).verified).toBe(false);
    expect(verifyCitation({ ...claim, endLine: undefined }, snapshots).actualExcerpt).toBe("  quoted()");
  });
});

describe("verifyAnchorsAgainstSnapshots", () => {
  const anchor: EvidenceAnchor = {
    id: "a", provider: "local", repo: snapshot.repo, ref: sha, path: snapshot.path,
    role: "implementation", startLine: 2, endLine: 2, matchText: "quoted()", proofLevel: "candidate",
  };
  it("promotes exact quotations and downgrades prose, mutable refs and mismatches", () => {
    const otherCommit = createProviderFileSnapshot({
      provider: "github", repo: snapshot.repo, path: snapshot.path, resolvedRevision: "b".repeat(40), readStatus: "complete", content,
    })!;
    const { verifiedAnchors, results } = verifyAnchorsAgainstSnapshots([
      anchor,
      { ...anchor, id: "b", ref: "main", proofLevel: "proved", supportMethod: "exact_source_quotation" },
      { ...anchor, id: "c", matchText: undefined },
      { ...anchor, id: "d", matchText: "The function implements a policy" },
    ], [otherCommit, snapshot]);
    expect(verifiedAnchors[0]).toMatchObject({
      verified: true, proofLevel: "proved", evidencePolicyVersion: "phase1_exact_quotation_v1", supportMethod: "exact_source_quotation",
    });
    expect(verifiedAnchors[1]).toMatchObject({ verified: false, proofLevel: "partial", mismatchReason: expect.any(String) });
    expect(verifiedAnchors[1]?.supportMethod).toBeUndefined();
    expect(results.map(({ verified }) => verified)).toEqual([true, false, false, false]);
  });

  it("fails closed when snapshots claim conflicting bytes for the same revision and path", () => {
    const conflicting = createProviderFileSnapshot({
      provider: "github", repo: snapshot.repo, path: snapshot.path, resolvedRevision: sha, readStatus: "complete", content: "different",
    })!;
    const result = verifyAnchorsAgainstSnapshots([anchor], [snapshot, conflicting]);
    expect(result.results[0]).toMatchObject({ verified: false, mismatchReason: expect.stringContaining("disagree") });
  });
});
