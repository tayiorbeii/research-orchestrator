import { createHash } from "node:crypto";
import { EVIDENCE_POLICY_VERSION } from "../evidencePolicy.js";
import type { EvidenceAnchor } from "../ports/EvidenceProvider.js";

export interface VerifiedFileSnapshot {
  repo: string;
  sha: string;
  path: string;
  content: string;
}

export interface CitationClaim {
  repo: string;
  sha?: string;
  path: string;
  startLine?: number;
  endLine?: number;
  expectedText?: string;
  expectedContentHash?: string;
}

export interface CitationVerificationResult {
  verified: boolean;
  repo: string;
  sha?: string;
  path: string;
  startLine?: number;
  endLine?: number;
  contentHash?: string;
  actualExcerpt?: string;
  mismatchReason?: string;
}

export function isFullCommitSha(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
}

export function sourceLines(source: string): string[] {
  if (source === "") return [];
  const lines = source.split(/\r\n|\n|\r/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function hashSourceExcerpt(excerpt: string): string {
  return createHash("sha256").update(excerpt).digest("hex");
}

/** Verify a path-keyed snapshot without treating a mutable ref as a commit. */
export function verifyCitation(
  claim: CitationClaim,
  snapshotMap: ReadonlyMap<string, VerifiedFileSnapshot>,
): CitationVerificationResult {
  const { repo, sha, path } = claim;
  const identity = { repo, sha, path };
  const mismatch = (mismatchReason: string): CitationVerificationResult => ({
    ...identity,
    startLine: claim.startLine,
    endLine: claim.endLine,
    verified: false,
    mismatchReason,
  });

  if (!isFullCommitSha(sha)) return mismatch("Citation requires a full 40-character commit SHA.");
  const snapshot = snapshotMap.get(path);
  if (!snapshot || snapshot.path !== path) return mismatch("File is missing from the snapshot.");
  if (!repo || snapshot.repo !== repo) return mismatch("Snapshot repository does not match the citation.");
  if (!isFullCommitSha(snapshot.sha)) return mismatch("Snapshot requires a full 40-character commit SHA.");
  if (snapshot.sha.toLowerCase() !== sha.toLowerCase()) return mismatch("Snapshot SHA does not match the citation.");

  const lines = sourceLines(snapshot.content);
  const startLine = claim.startLine ?? 1;
  const endLine = claim.endLine ?? (claim.startLine === undefined ? lines.length : startLine);
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) ||
    startLine < 1 || endLine < startLine || endLine > lines.length) {
    return mismatch("Citation line range is invalid for the snapshot.");
  }
  const actualExcerpt = lines.slice(startLine - 1, endLine).join("\n");
  const contentHash = hashSourceExcerpt(actualExcerpt);
  const excerpt = { ...identity, startLine, endLine, actualExcerpt, contentHash };
  if (claim.expectedContentHash !== undefined &&
    claim.expectedContentHash.toLowerCase().replace(/^sha256:/, "") !== contentHash) {
    return { ...excerpt, verified: false, mismatchReason: "Citation content hash does not match." };
  }
  if (claim.expectedText !== undefined &&
    (!claim.expectedText.trim() || !actualExcerpt.includes(claim.expectedText.replace(/\r\n?/g, "\n")))) {
    return { ...excerpt, verified: false, mismatchReason: "Expected text is absent from the cited lines." };
  }
  return { ...excerpt, verified: true };
}

export function verifyAnchor(
  anchor: EvidenceAnchor,
  snapshots: ReadonlyMap<string, VerifiedFileSnapshot>,
): CitationVerificationResult {
  const result = verifyCitation({
    repo: anchor.repo ?? "",
    sha: anchor.ref,
    path: anchor.path,
    startLine: anchor.startLine,
    endLine: anchor.endLine,
    expectedText: anchor.matchText,
  }, snapshots);
  if (result.verified && !anchor.matchText?.trim()) {
    return { ...result, verified: false, mismatchReason: "Anchor requires an exact source quotation." };
  }
  return result;
}

type CheckedAnchor = EvidenceAnchor & { verified: boolean; mismatchReason?: string };

/** Preserve anchor order and downgrade unsupported anchors, including preexisting proof labels. */
export function verifyAnchorsAgainstSnapshots(
  anchors: readonly EvidenceAnchor[],
  snapshots: readonly VerifiedFileSnapshot[] | ReadonlyMap<string, VerifiedFileSnapshot>,
): { verifiedAnchors: CheckedAnchor[]; results: CitationVerificationResult[] } {
  const byPath = new Map<string, VerifiedFileSnapshot[]>();
  for (const snapshot of snapshots.values()) {
    const matches = byPath.get(snapshot.path);
    if (matches) matches.push(snapshot);
    else byPath.set(snapshot.path, [snapshot]);
  }

  const results = anchors.map((anchor) => {
    const candidates = byPath.get(anchor.path) ?? [];
    const matching = candidates.filter((snapshot) =>
      snapshot.repo === anchor.repo && snapshot.sha?.toLowerCase() === anchor.ref?.toLowerCase());
    const snapshot = matching[0] ?? candidates[0];
    const result = verifyAnchor(anchor, snapshot ? new Map([[anchor.path, snapshot]]) : new Map());
    if (result.verified && matching.some((candidate) => candidate.content !== snapshot?.content)) {
      return { ...result, verified: false, mismatchReason: "Snapshots disagree on the cited file content." };
    }
    return result;
  });
  const verifiedAnchors = anchors.map((anchor, index): CheckedAnchor => {
    const result = results[index]!;
    if (result.verified) {
      return {
        ...anchor,
        startLine: result.startLine,
        endLine: result.endLine,
        proofLevel: "proved",
        evidencePolicyVersion: EVIDENCE_POLICY_VERSION,
        supportMethod: "exact_source_quotation",
        verified: true,
      };
    }
    return {
      ...anchor,
      proofLevel: anchor.proofLevel === "proved" ? "partial" : anchor.proofLevel,
      supportMethod: undefined,
      verified: false,
      mismatchReason: result.mismatchReason,
    };
  });
  return { verifiedAnchors, results };
}
