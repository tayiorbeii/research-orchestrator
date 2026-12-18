import { Schema } from "effect";
import { decodeStrictSync, mutableArray, mutableStruct, optional } from "../../schemas/schemaHelpers.js";
import {
  CandidateRepoSchema,
  EvidenceAnchorSchema,
  FeatureSpecSchema,
} from "../../schemas/index.js";
import { scoreCandidate } from "../../core/scoreCandidate.js";
import { downgradeImportedAnchor } from "../../core/evidencePolicy.js";

export const scoreReposInputSchema = mutableStruct({
  featureSpec: FeatureSpecSchema.annotate({ description: "Feature spec produced by research.findImplementations." }),
  candidates: mutableArray(CandidateRepoSchema),
  evidence: optional(mutableArray(EvidenceAnchorSchema))
    .annotate({ description: "Exact evidence anchors already collected for these candidates." }),
  evidencePolicy: optional(Schema.Literals(["metadata", "file_slices", "deep_proof"])),
});
export type ScoreReposInput = Schema.Schema.Type<typeof scoreReposInputSchema>;

/** research.scoreRepos — score existing candidates against a feature spec. */
export async function scoreRepos(input: unknown) {
  const parsed = decodeStrictSync(scoreReposInputSchema, input);
  const evidence = (parsed.evidence ?? []).map(downgradeImportedAnchor);

  const scoredCandidates = parsed.candidates.map((candidate) =>
    scoreCandidate(
      parsed.featureSpec,
      {
        ...candidate,
        candidateSignals: candidate.candidateSignals.map((signal) => ({
          ...signal,
          confidence: Math.min(signal.confidence, 0.49),
          evidence: signal.evidence?.map(downgradeImportedAnchor),
        })),
      },
      evidence.filter((a) => !a.repo || a.repo === candidate.repo),
    ),
  );

  const accepted = scoredCandidates.filter((s) => s.nextAction === "extract").length;
  const rejected = scoredCandidates.filter((s) => s.nextAction === "reject").length;

  return {
    scoredCandidates,
    summary: {
      accepted,
      rejected,
      needsMoreEvidence: scoredCandidates.length - accepted - rejected,
    },
  };
}
