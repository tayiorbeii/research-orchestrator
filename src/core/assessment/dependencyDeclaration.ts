import type { ClaimAssessment, SourceObservation } from "../../schemas/researchContracts.js";
import { isAssessableObservation } from "../evidencePolicy.js";
import {
  detectManifestFormat,
  isDependencyManifestPath,
  matchesDependencyEntry,
  parseDependencyManifest,
} from "./dependencyManifests.js";
import { renderTargetAssertion, type ClaimAssessor, type ClaimSpec } from "./types.js";
import { sameSubject, verdict } from "./verdict.js";

const assertionPattern = /^package\s+(.+?)\s+is declared at constraint\s+(.*?)\s+in file\s+(.+)$/i;

const assessment = (claim: ClaimSpec, status: ClaimAssessment["status"], ids: string[], rationale: string, limitations: string[], remaining: string[], observationOrigin?: SourceObservation["origin"]) =>
  verdict(claim, "dependency_declaration", status, ids, rationale, limitations, remaining, observationOrigin);

export const dependencyDeclarationAssessor: ClaimAssessor = (claim, observations) => {
  if (claim.target && claim.assertion !== renderTargetAssertion(claim.target)) return assessment(claim, "unsupported", [], "assertion does not match structured target", ["The assertion must render the structured target exactly."], ["Use the canonical assertion rendered from the structured target."]);
  if (claim.target && claim.target.kind !== "dependency") return assessment(claim, "unsupported", [], "structured target does not match dependency assessor", [], ["Use a dependency target for dependency declaration assessment."]);
  const structured = claim.target?.kind === "dependency" ? claim.target : undefined;
  const match = structured ? undefined : claim.assertion.match(assertionPattern);
  if (!structured && !match) return assessment(claim, "unsupported", [], "The assertion does not use the narrow package declaration form understood by this assessor.", ["Only package name, literal constraint, and source file declarations are assessed."], ["Restate the claim as a package declaration fact."]);

  const assertedName = structured?.packageName ?? match![1]!;
  const assertedConstraint = structured ? structured.constraint : match![2]!;
  const assertedPath = structured ? structured.file : match![3]!;
  const matching = observations.filter((item) => sameSubject(claim, item) && (assertedPath === undefined || item.path === assertedPath) && item.excerpt !== undefined);
  if (matching.length === 0) return assessment(claim, "not_assessed", [], "No same-repository, matching-revision observation was available for the asserted file.", ["An exact resolved revision is required when the claim names one."], ["Read the asserted file at the claim's repository revision."]);
  if (!matching.some(isAssessableObservation)) return assessment(claim, "not_assessed", matching.map((item) => item.id), "Non-engine observations cannot produce engine-supported assessments.", ["Only engine or synthetic declaration observations are assessed."], ["Read the declaration from an engine-origin source observation."]);

  // Without an asserted file, only a declaration manifest can prove the
  // claim. Examine manifests first and keep looking until one establishes the
  // declaration: returning on the first observation let a docs page that
  // merely mentions the package mask a manifest read after it.
  const isManifest = (item: SourceObservation) => Boolean(item.path && isDependencyManifestPath(item.path));
  const assessable = matching.filter(isAssessableObservation);
  const ordered = assertedPath === undefined ? [...assessable.filter(isManifest), ...assessable.filter((item) => !isManifest(item))] : assessable;
  const partialMatches: Array<{ assessment: ClaimAssessment; origin: SourceObservation["origin"] }> = [];
  const incompleteManifestMisses: Array<{ assessment: ClaimAssessment; origin: SourceObservation["origin"] }> = [];
  let firstCompleteManifestMiss: ClaimAssessment | undefined;
  let firstNonManifestMiss: ClaimAssessment | undefined;

  for (const observation of ordered) {
    const excerpt = observation.excerpt!;
    const limitations: string[] = [];
    let found = false;
    let parseable = false;
    let incompleteCoverage = false;

    const format = detectManifestFormat(assertedPath ?? observation.path ?? "");
    const isFragment =
      observation.readStatus !== "complete" ||
      (observation.startLine !== undefined && observation.startLine > 1) ||
      (observation.offsetStart !== undefined && observation.offsetStart > 0);

    if (format) {
      if (format !== "requirements_txt" && isFragment) {
        incompleteCoverage = true;
        limitations.push("A partial or mid-file manifest fragment cannot safely establish declarations because enclosing syntax is unknown.");
      } else {
        const parsed = parseDependencyManifest(format, excerpt);
        parseable = parsed.parseable;
        incompleteCoverage = parsed.incompleteCoverage || observation.readStatus !== "complete";
        limitations.push(...parsed.limitations);
        if (parsed.parseable) {
          const matched = parsed.entries.find((entry) =>
            matchesDependencyEntry(format, entry, assertedName, assertedConstraint),
          );
          if (matched) {
            found = true;
            const constraintDescription = assertedConstraint === undefined
              ? ` at observed constraint ${matched.constraint || "(none)"}`
              : "";
            limitations.push(`Declaration was found in ${matched.section}${constraintDescription}; this does not prove invocation, installation, or enforcement.`);
          }
        }
        if (format === "requirements_txt" && observation.readStatus === "partial") {
          limitations.push("Only the returned requirements.txt excerpt was inspected.");
        }
      }
    } else {
      incompleteCoverage = true;
      limitations.push("Only recognized dependency manifest formats (package.json, requirements.txt, pyproject.toml, setup.cfg, setup.py, Pipfile, and R DESCRIPTION) are parsed.");
    }

    if (observation.readStatus === "partial") limitations.push("A partial read cannot establish absence outside the excerpt.");
    if (observation.revisionStatus !== "immutable") limitations.push("The observation revision is not established as immutable.");

    if (found) {
      if (!incompleteCoverage && observation.readStatus === "complete") {
        return assessment(
          claim,
          "supported",
          [observation.id],
          "The parsed declaration matches the package name and literal constraint in the same-subject observation.",
          limitations.length ? limitations : ["A declaration does not prove invocation, installation, or enforcement."],
          [],
          observation.origin,
        );
      }
      partialMatches.push({
        assessment: assessment(
          claim,
          "partial",
          [observation.id],
          "The excerpt contains the requested declaration, but its provenance or parser coverage prevents full engine support.",
          limitations.length ? limitations : ["A declaration does not prove invocation, installation, or enforcement."],
          ["Verify the remaining provenance or manifest coverage."],
          observation.origin,
        ),
        origin: observation.origin,
      });
      continue;
    }

    if (format && parseable && !incompleteCoverage && observation.readStatus === "complete") {
      firstCompleteManifestMiss ??= assessment(
        claim,
        "unsupported",
        [observation.id],
        "The observed declaration file did not establish the asserted package and constraint; unsupported does not mean false.",
        [...limitations, "Declarations do not establish whether a package is invoked or enforced."],
        ["Inspect a complete same-revision declaration source or narrow the assertion."],
        observation.origin,
      );
      continue;
    }

    const miss = assessment(
      claim,
      "partial",
      [observation.id],
      "The available excerpt or format does not establish the asserted declaration.",
      limitations.length ? limitations : ["The source could not be parsed safely."],
      ["Provide a complete supported-format declaration excerpt."],
      observation.origin,
    );
    if (format) {
      incompleteManifestMisses.push({ assessment: miss, origin: observation.origin });
    } else {
      firstNonManifestMiss ??= miss;
    }
  }

  if (partialMatches.length > 0) {
    const combined = [...partialMatches, ...incompleteManifestMisses];
    if (combined.length === 1) return partialMatches[0]!.assessment;
    const first = partialMatches[0]!;
    const mergedOrigin = combined.some((item) => item.origin === "engine") ? "engine" : first.origin;
    return assessment(
      claim,
      "partial",
      [...new Set(combined.flatMap((item) => item.assessment.requiredObservationIds))],
      first.assessment.rationale,
      [...new Set(combined.flatMap((item) => item.assessment.limitations))],
      [...new Set(combined.flatMap((item) => item.assessment.remainingObligations))],
      mergedOrigin,
    );
  }
  if (incompleteManifestMisses.length > 0) {
    const first = incompleteManifestMisses[0]!;
    if (incompleteManifestMisses.length === 1) return first.assessment;
    const mergedOrigin = incompleteManifestMisses.some((item) => item.origin === "engine") ? "engine" : first.origin;
    return assessment(
      claim,
      "partial",
      [...new Set(incompleteManifestMisses.flatMap((item) => item.assessment.requiredObservationIds))],
      first.assessment.rationale,
      [...new Set(incompleteManifestMisses.flatMap((item) => item.assessment.limitations))],
      [...new Set(incompleteManifestMisses.flatMap((item) => item.assessment.remainingObligations))],
      mergedOrigin,
    );
  }
  if (firstCompleteManifestMiss) return firstCompleteManifestMiss;
  if (firstNonManifestMiss) return firstNonManifestMiss;
  return assessment(claim, "unsupported", matching.map((item) => item.id), "No matching declaration was found in the supplied same-subject observation.", ["Unsupported means the evidence does not establish the claim, not that it is false.", "Dependency presence never establishes invocation or enforcement."], ["Inspect the relevant declaration section and source context."]);
};
