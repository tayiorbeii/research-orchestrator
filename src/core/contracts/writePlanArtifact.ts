import { Schema } from "effect";
import { decodeStrictSync, mutableArray, mutableStruct, optional } from "../../schemas/schemaHelpers.js";
import { EvidenceAnchorSchema, ResearchRunSchema, ResearchRunV2Schema, type ResearchRun } from "../../schemas/index.js";
import { writeArtifacts } from "../writeArtifacts.js";
import type { RunStore } from "../ports/ResearchRuntime.js";
import { ResearchError } from "../errors.js";
import { LEGACY_EVIDENCE_POLICY_VERSION, downgradeImportedAnchor, downgradeImportedScore } from "../evidencePolicy.js";
import { deriveCoverage } from "../assessment/coverage.js";

export const writePlanArtifactInputSchema = mutableStruct({
  runId: optional(Schema.String).annotate({ description: "Id of a cached research run." }),
  researchRun: optional(Schema.Union([ResearchRunV2Schema, ResearchRunSchema])).annotate({ description: "Inline research run (overrides runId)." }),
  evidence: optional(mutableArray(EvidenceAnchorSchema)),
  outDir: Schema.NonEmptyString,
  formats: optional(mutableArray(Schema.Literals(["research_md", "plan_md", "evidence_json", "checklist_md"]))),
  persistPrivateEvidence: optional(Schema.Boolean).annotate({
    description: "Allow writing source excerpts from private or unconfirmed-visibility inline runs (default false).",
  }),
  targetProject: optional(mutableStruct({
    stack: optional(mutableArray(Schema.String)),
    constraints: optional(mutableArray(Schema.String)),
    existingFiles: optional(mutableArray(Schema.String)),
  })),
});
export type WritePlanArtifactInput = Schema.Schema.Type<typeof writePlanArtifactInputSchema>;

/** research.writePlanArtifact — write markdown/JSON artifacts from a run. */
export async function writePlanArtifact(input: unknown, runs: Pick<RunStore, "loadRun">) {
  const parsed = decodeStrictSync(writePlanArtifactInputSchema, input);

  let run = parsed.researchRun
    ? downgradeInlineRun(parsed.researchRun)
    : undefined;
  if (!run && parsed.runId) {
    run = await runs.loadRun(parsed.runId);
  }
  if (!run) {
    throw new ResearchError(
      "artifact_write_failed",
      "No research run provided: pass researchRun inline or a runId of a cached run.",
      {
        recoverable: true,
        suggestedAction: "Call research.findImplementations first, then pass its runId.",
      },
    );
  }

  const importedEvidence = parsed.evidence?.map((anchor) => {
    const downgraded = downgradeImportedAnchor(anchor);
    if (parsed.persistPrivateEvidence === true) return downgraded;
    const { matchText: _omitted, ...rest } = downgraded;
    return rest;
  });

  const artifacts = await writeArtifacts(run, parsed.outDir, {
    evidence: importedEvidence,
    formats: parsed.formats,
    ...(parsed.researchRun ? { repoVisibility: new Map() } : {}),
    ...(parsed.persistPrivateEvidence !== undefined ? { persistPrivateEvidence: parsed.persistPrivateEvidence } : {}),
  });

  const unresolvedQuestions = run.schemaVersion === 2 && run.brief
    ? (run.coverage ?? []).filter((question) => question.status !== "satisfied").flatMap((question) => question.unsatisfiedObligations.map((fact) => `${question.questionId}: ${fact}`))
    : [...new Set(run.scoredCandidates.flatMap((s) => s.missingProof.map((m) => `${s.repo}: ${m}`)))];
  const receipt = run.schemaVersion === 2 && run.observations && run.assessments && run.candidateStates
    ? deriveCoverage({
        spec: run.featureSpec, candidates: run.candidates.map((candidate) => candidate.repo),
        states: run.candidateStates, observations: run.observations, assessments: run.assessments,
      })
    : undefined;

  return {
    artifacts,
    summary: `Wrote ${artifacts.length} artifact(s) for run ${run.id} to ${parsed.outDir}.`,
    unresolvedQuestions,
    ...(receipt ? {
      coverage: receipt.coverage,
      outcome: {
        ...receipt.outcome,
        reasons: [...new Set([...receipt.outcome.reasons, ...(run.outcome?.reasons ?? [])])],
      },
    } : {}),
  };
}

export function downgradeInlineRun(run: ResearchRun): ResearchRun {
  return {
    ...run,
    evidencePolicyVersion: run.schemaVersion === 2 ? run.evidencePolicyVersion : LEGACY_EVIDENCE_POLICY_VERSION,
    ...(run.schemaVersion === 2 ? {
      observations: (run.observations ?? []).map((observation) => ({ ...observation, origin: "external" as const })),
      assessments: (run.assessments ?? []).map((assessment) => {
        const { evidenceOrigin: _evidenceOrigin, ...rest } = assessment;
        return { ...rest, assessorOrigin: "external" as const };
      }),
      candidateStates: (run.candidateStates ?? []).map((candidate) => ({
        ...candidate,
        ...(candidate.state === "eligible" ? { state: "ineligible" as const, reason: "Inline candidate disposition is externally asserted." } : {}),
      })),
      explanationResults: (run.explanationResults ?? []).map((result) => result.status === "succeeded"
        ? { ...result, explanation: downgradeExplanation(result.explanation) }
        : result),
    } : {}),
    scoredCandidates: run.scoredCandidates.map(downgradeImportedScore),
    candidates: run.candidates.map((candidate) => ({
      ...candidate,
      candidateSignals: candidate.candidateSignals.map((signal) => ({
        ...signal,
        confidence: Math.min(signal.confidence, 0.49),
        evidence: signal.evidence?.map(downgradeImportedAnchor),
      })),
    })),
    explanations: run.explanations.map(downgradeExplanation),
  };
}

function downgradeExplanation(explanation: ResearchRun["explanations"][number]): ResearchRun["explanations"][number] {
  const stripEnrichmentConfidence = explanation.source === "deepwiki" || explanation.source === "hybrid";
  return {
    ...explanation,
    evidencePolicyVersion: LEGACY_EVIDENCE_POLICY_VERSION,
    answers: explanation.answers.map((answer) => {
      const { confidence, ...rest } = answer;
      const omitConfidence = stripEnrichmentConfidence || answer.source === "deepwiki" || answer.source === "hybrid";
      return {
        ...rest,
        verified: false,
        ...(!omitConfidence && confidence !== undefined ? { confidence: Math.min(confidence, 0.5) } : {}),
        evidence: answer.evidence.map(downgradeImportedAnchor),
      };
    }),
    implementationMap: {
      ...explanation.implementationMap,
      files: explanation.implementationMap.files.map((file) => ({
        ...file,
        evidence: file.evidence.map(downgradeImportedAnchor),
      })),
    },
  };
}
