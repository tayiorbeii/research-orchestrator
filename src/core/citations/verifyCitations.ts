import { createHash } from "node:crypto";
import { EVIDENCE_POLICY_VERSION } from "../evidencePolicy.js";
import type { EvidenceAnchor, FileEvidence } from "../ports/EvidenceProvider.js";

const TRUSTED_SNAPSHOT = Symbol("research-orchestrator.trustedCommitSnapshot");
const TRUSTED_SNAPSHOTS = new WeakSet<object>();

export type SnapshotProvenance = "git_blob" | "provider_pinned_read";

export interface VerifiedFileSnapshot {
  readonly repo: string;
  readonly sha: string;
  readonly path: string;
  readonly content: string;
  readonly provenance: SnapshotProvenance;
}

export function isTrustedSnapshot(value: unknown): value is VerifiedFileSnapshot {
  return typeof value === "object" && value !== null &&
    TRUSTED_SNAPSHOTS.has(value) &&
    (value as Record<PropertyKey, unknown>)[TRUSTED_SNAPSHOT] === true;
}

function registerTrustedSnapshot(snapshot: {
  readonly repo: string;
  readonly sha: string;
  readonly path: string;
  readonly content: string;
  readonly provenance: SnapshotProvenance;
}): VerifiedFileSnapshot {
  Object.defineProperty(snapshot, TRUSTED_SNAPSHOT, { value: true, enumerable: false, configurable: false });
  const frozen = Object.freeze(snapshot);
  TRUSTED_SNAPSHOTS.add(frozen);
  return frozen;
}

export function createGitBlobSnapshot(input: {
  readonly repo: string;
  readonly sha: string;
  readonly path: string;
  readonly content: string;
  readonly gitBlobOid: string;
}): VerifiedFileSnapshot {
  if (!input.repo || !input.path) throw new Error("Git blob snapshot requires a repository and file path.");
  if (!isFullCommitSha(input.sha)) throw new Error("Git blob snapshot requires a full 40-character commit SHA.");
  if (!isFullCommitSha(input.gitBlobOid)) throw new Error("Git blob snapshot requires a full 40-character blob OID.");
  const bytes = Buffer.from(input.content, "utf8");
  const digest = createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
  if (digest !== input.gitBlobOid.toLowerCase()) {
    throw new Error("Git blob content does not match the committed blob OID.");
  }
  return registerTrustedSnapshot({
    repo: input.repo,
    sha: input.sha.toLowerCase(),
    path: input.path,
    content: input.content,
    provenance: "git_blob",
  });
}

export function createProviderFileSnapshot(evidence: FileEvidence): VerifiedFileSnapshot | undefined {
  if (!evidence.repo || !evidence.path || typeof evidence.content !== "string") return undefined;
  if (evidence.readStatus !== "complete" || evidence.isBinary || evidence.lfsPointer || evidence.unavailableReason) {
    return undefined;
  }
  if (!isFullCommitSha(evidence.resolvedRevision)) return undefined;
  return registerTrustedSnapshot({
    repo: evidence.repo,
    sha: evidence.resolvedRevision.toLowerCase(),
    path: evidence.path,
    content: evidence.content,
    provenance: "provider_pinned_read",
  });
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
  if (!isTrustedSnapshot(snapshot)) return mismatch("Snapshot must be constructed from a trusted commit-backed source.");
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
  if (claim.expectedText === undefined && claim.expectedContentHash === undefined) {
    return { ...excerpt, verified: false, mismatchReason: "Citation requires an expected quotation or content hash." };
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
