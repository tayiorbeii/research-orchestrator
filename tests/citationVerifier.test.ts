import { describe, expect, it } from "vitest";
import {
  hashSourceExcerpt,
  verifyAnchorsAgainstSnapshots,
  verifyCitation,
  type CitationClaim,
  type VerifiedFileSnapshot,
} from "../src/core/citations/verifyCitations.js";
import type { EvidenceAnchor } from "../src/core/ports/EvidenceProvider.js";

const sha = "a".repeat(40);
const snapshot: VerifiedFileSnapshot = {
  repo: "example/proof", sha, path: "src/example.ts", content: "line one\r\n  quoted()\r\nline three\r\n",
};
const snapshots = new Map([[snapshot.path, snapshot]]);
const claim: CitationClaim = { repo: snapshot.repo, sha, path: snapshot.path, startLine: 2, endLine: 3 };

describe("verifyCitation", () => {
  it.each([undefined, "main", "a".repeat(39), "x".repeat(40)])("rejects non-commit claims (%s)", (ref) => {
    expect(verifyCitation({ ...claim, sha: ref }, snapshots)).toMatchObject({
      verified: false, mismatchReason: expect.stringContaining("40-character"),
    });
  });

  it("requires a pinned snapshot for the same repository, revision and path", () => {
    expect(verifyCitation(claim, new Map([[snapshot.path, { ...snapshot, sha: "main" }]])).mismatchReason).toContain("40-character");
    expect(verifyCitation(claim, new Map([[snapshot.path, { ...snapshot, sha: undefined! }]])).verified).toBe(false);
    expect(verifyCitation({ ...claim, sha: "b".repeat(40) }, snapshots).mismatchReason).toContain("SHA does not match");
    expect(verifyCitation({ ...claim, repo: "example/other" }, snapshots).mismatchReason).toContain("repository");
    expect(verifyCitation({ ...claim, path: "missing.ts" }, snapshots).mismatchReason).toContain("missing");
    expect(verifyCitation(claim, new Map([[snapshot.path, { ...snapshot, path: "other.ts" }]])).verified).toBe(false);
  });

  it.each([[0, 1], [-1, 3], [2, 1], [2, 4], [1.5, 2], [1, NaN]])(
    "rejects invalid line ranges (%s, %s)",
    (startLine, endLine) => {
      expect(verifyCitation({ ...claim, startLine, endLine }, snapshots).mismatchReason).toContain("line range");
    },
  );

  it("verifies exact normalized text and the canonical SHA-256 slice", () => {
    const actualExcerpt = "  quoted()\nline three";
    const contentHash = hashSourceExcerpt(actualExcerpt);
    expect(verifyCitation({
      ...claim, sha: sha.toUpperCase(), expectedText: "quoted()\r\nline three", expectedContentHash: `sha256:${contentHash}`,
    }, snapshots)).toMatchObject({ verified: true, actualExcerpt, contentHash, startLine: 2, endLine: 3 });
    expect(verifyCitation({ ...claim, expectedContentHash: contentHash }, snapshots).verified).toBe(true);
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
    const { verifiedAnchors, results } = verifyAnchorsAgainstSnapshots([
      anchor,
      { ...anchor, id: "b", ref: "main", proofLevel: "proved", supportMethod: "exact_source_quotation" },
      { ...anchor, id: "c", matchText: undefined },
      { ...anchor, id: "d", matchText: "The function implements a policy" },
    ], [{ ...snapshot, sha: "b".repeat(40) }, snapshot]);
    expect(verifiedAnchors[0]).toMatchObject({
      verified: true, proofLevel: "proved", evidencePolicyVersion: "phase1_exact_quotation_v1", supportMethod: "exact_source_quotation",
    });
    expect(verifiedAnchors[1]).toMatchObject({ verified: false, proofLevel: "partial", mismatchReason: expect.any(String) });
    expect(verifiedAnchors[1]?.supportMethod).toBeUndefined();
    expect(results.map(({ verified }) => verified)).toEqual([true, false, false, false]);
  });

  it("fails closed when snapshots claim conflicting bytes for the same revision and path", () => {
    const result = verifyAnchorsAgainstSnapshots([anchor], [snapshot, { ...snapshot, content: "different" }]);
    expect(result.results[0]).toMatchObject({ verified: false, mismatchReason: expect.stringContaining("disagree") });
  });
});
