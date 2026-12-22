import type { ResearchBrief } from "../../schemas/researchBrief.js";
import type { ClaimAssessment, QuestionCoverage, RunOutcome, SourceObservation } from "../../schemas/researchContracts.js";
import type { ProbeOutcome, SearchProbeV2 } from "../../schemas/searchProbeV2.js";
import { assessmentMatchesFact } from "./claimLedger.js";
import { isDependencyManifestPath } from "./dependencyManifests.js";
import { embeddedRustTestFollowUp } from "./types.js";

type Obligation = ResearchBrief["questions"][number]["obligations"][number];
type BriefFact = Obligation["facts"][number];

export interface BriefCoverageInput {
  brief: ResearchBrief;
  candidateRepos: readonly string[];
  observations: readonly SourceObservation[];
  assessments: readonly ClaimAssessment[];
  probes: readonly SearchProbeV2[];
  probeOutcomes: readonly ProbeOutcome[];
  providerName?: string;
}

/**
 * Question coverage and run outcome for a brief-driven run. Pure, so the engine,
 * artifact rendering, and explanations derive identical results (R14); inline runs
 * reach here with downgraded assessments, so only engine support counts.
 */
export function deriveBriefCoverage(input: BriefCoverageInput): { coverage: QuestionCoverage[]; outcome: RunOutcome } {
  const { brief, candidateRepos, observations, assessments, probes, probeOutcomes } = input;
  const orderedRepos = [...new Set(candidateRepos)].sort();
  const supportedAssessments = assessments.filter((item) => item.status === "supported" && item.assessorOrigin === "engine");
  const coverage = brief.questions.map((question): QuestionCoverage => {
    const questionAssessments = assessments.filter((assessment) => assessment.questionId === question.id);
    const supported = supportedAssessments.filter((item) => item.questionId === question.id);
    const partial = questionAssessments.filter((item) => item.status === "partial");
    const questionAttempted = probeOutcomes.some((outcome) => {
      const probe = probes.find((item) => item.id === outcome.probeId);
      return probe?.questionIds.includes(question.id) && outcome.status !== "not_attempted";
    }) || observations.some((observation) => question.obligations.some((obligation) => obligation.facts.some((fact) => factObservedBy(fact, observation))));
    const unsatisfiedObligations: string[] = [];
    const candidateGaps: NonNullable<QuestionCoverage["candidateGaps"]> = [];
    let satisfied = questionAttempted;
    for (const [obligationIndex, obligation] of question.obligations.entries()) {
      const { byRepo, missingAcrossRepos, isSatisfied } = assessObligation(question.id, obligation, obligationIndex, orderedRepos, supportedAssessments);
      if (isSatisfied) continue;
      satisfied = false;
      for (const { repo, missing } of byRepo) {
        for (const factIndex of missing) candidateGaps.push({ repo, obligationIndex, factIndex });
      }
      // Repositories arrive in stable order. Keep the first on equal coverage.
      const missing = obligation.scope === "same_repository"
        ? byRepo.reduce((best, candidate) => candidate.missing.length < best.length ? candidate.missing : best,
          obligation.facts.map((_, index) => index))
        : missingAcrossRepos;
      unsatisfiedObligations.push(...missing.map((factIndex) => factLabel(obligation.facts[factIndex]!)));
    }
    const status = satisfied ? "satisfied" as const : partial.length || supported.length ? "partial" as const : questionAttempted ? "unresolved" as const : "not_attempted" as const;
    const manualFollowUps = new Set<string>();
    for (const { repo, obligationIndex, factIndex } of candidateGaps) {
      const fact = question.obligations[obligationIndex]!.facts[factIndex]!;
      for (const observation of observations) {
        if (observation.repo !== repo) continue;
        const followUp = embeddedRustTestFollowUp(fact, observation);
        if (followUp) manualFollowUps.add(followUp);
      }
    }
    return {
      questionId: question.id,
      status,
      supportedClaimIds: supported.map((item) => item.claimId),
      partialClaimIds: partial.map((item) => item.claimId),
      contradictedClaimIds: questionAssessments.filter((item) => item.status === "contradicted").map((item) => item.claimId),
      unsatisfiedObligations,
      ...(candidateGaps.length ? { candidateGaps } : {}),
      uninspectedCandidates: candidateRepos.filter((repo) => !observations.some((observation) => observation.repo === repo)),
      unavailableSources: observations.filter((observation) => observation.readStatus === "unavailable" || observation.readStatus === "failed").map((observation) => `${observation.repo}:${observation.path}`),
      suggestedNextActions: status === "satisfied" ? [] : [`Inspect evidence for: ${question.statement}`, ...manualFollowUps],
    };
  });
  const required = coverage.filter((item) => brief.questions.find((question) => question.id === item.questionId)?.required);
  const complete = required.length > 0 && required.every((question) => question.status === "satisfied");
  const anySatisfied = required.some((question) => question.status === "satisfied");
  const outcome: RunOutcome = {
    status: complete ? "complete" : anySatisfied ? "partial" : "inconclusive",
    reasons: [
      ...(complete ? [] : [required.every((question) => question.status === "not_attempted") ? "Required questions were not attempted." : "Required questions remain unsatisfied."]),
      ...(input.providerName === "mock" ? ["synthetic_evidence"] : []),
      ...(probeOutcomes.some((item) => item.failureKind === "transport_failure") ? ["provider_transport_failed"] : []),
      ...(probeOutcomes.some((item) => item.failureKind === "rate_limited") ? ["provider_rate_limited"] : []),
      ...(probeOutcomes.some((item) => item.failureKind === "access_denied") ? ["provider_access_denied"] : []),
      ...(probeOutcomes.some((item) => item.failureKind === "pagination_limit" || item.resultClass === "pagination_limit") ? ["provider_pagination_limit"] : []),
    ],
  };
  return { coverage, outcome };
}

export function obligationSatisfied(
  questionId: string,
  obligation: Obligation,
  obligationIndex: number,
  candidateRepos: readonly string[],
  assessments: readonly ClaimAssessment[],
): boolean {
  const supported = assessments.filter((item) => item.status === "supported" && item.assessorOrigin === "engine");
  return assessObligation(questionId, obligation, obligationIndex, candidateRepos, supported).isSatisfied;
}

function assessObligation(
  questionId: string, obligation: Obligation, obligationIndex: number,
  candidateRepos: readonly string[], supported: readonly ClaimAssessment[],
) {
  const refs = obligation.facts.map(({ kind }, factIndex) => ({ questionId, obligationIndex, factIndex, kind }));
  const byRepo = candidateRepos.map((repo) => ({
    repo,
    missing: refs.filter((ref) => !supported.some((assessment) =>
      assessment.subject.repo === repo && assessmentMatchesFact(assessment, ref))).map(({ factIndex }) => factIndex),
  }));
  const missingAcrossRepos = refs.map(({ factIndex }) => factIndex).filter((index) =>
    byRepo.every(({ missing }) => missing.includes(index)));
  const satisfies = (missing: number[]) => obligation.combine === "all" ? missing.length === 0 : missing.length < refs.length;
  const isSatisfied = obligation.scope === "same_repository"
    ? byRepo.some(({ missing }) => satisfies(missing))
    : satisfies(missingAcrossRepos);
  return { byRepo, missingAcrossRepos, isSatisfied };
}

export function factLabel(fact: BriefFact): string {
  return fact.kind === "dependency" ? `${fact.packageName} declared` : fact.kind === "config" ? `${fact.keyPath} configuration` : fact.kind === "workflow" ? `workflow command ${fact.command}` : fact.signals.join(" and ");
}

function factObservedBy(fact: BriefFact, observation: SourceObservation): boolean {
  if (fact.kind === "dependency" && !fact.file) {
    return observation.path !== undefined && isDependencyManifestPath(observation.path);
  }
  return factPath(fact) === observation.path;
}

function factPath(fact: BriefFact): string | undefined {
  return fact.kind === "quotation" ? fact.path : fact.kind === "dependency" ? fact.file : fact.kind === "config" ? fact.file ?? "README.md" : fact.file ?? ".github/workflows/ci.yml";
}
