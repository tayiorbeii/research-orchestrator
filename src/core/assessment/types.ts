import { isAssessableObservation, isExactQuotationSupport } from "../evidencePolicy.js";
import type { ClaimAssessment, ClaimFactRef, SourceObservation } from "../../schemas/researchContracts.js";
import { configValueAssessor } from "./configValue.js";
import { dependencyDeclarationAssessor } from "./dependencyDeclaration.js";
import { workflowCommandAssessor } from "./workflowCommand.js";
import { sameSubject, verdict } from "./verdict.js";
import { classifySourcePath, isTestSourcePath } from "../sourceSelection.js";

export type ClaimTarget =
  | { kind: "dependency"; packageName: string; constraint?: string; file?: string }
  | { kind: "config"; keyPath: string; value?: unknown; file?: string }
  | { kind: "workflow"; command: string; file?: string }
  | { kind: "quotation"; path?: string; signals: string[]; claimScope?: "advertised" | "proposed" | "implemented" | "tested" };

export function renderTargetAssertion(target: ClaimTarget): string {
  switch (target.kind) {
    case "dependency":
      return `package ${target.packageName} is declared${target.constraint === undefined ? "" : ` at constraint ${target.constraint}`} ${target.file ? `in file ${target.file}` : "in a dependency manifest"}`;
    case "config":
      return Object.hasOwn(target, "value")
        ? `key path ${target.keyPath} has literal value ${JSON.stringify(target.value)} ${target.file ? `in file ${target.file}` : "in a JSON file"}`
        : `key path ${target.keyPath} is present ${target.file ? `in file ${target.file}` : "in a JSON file"}`;
    case "workflow":
      return `workflow command ${target.command} is present ${target.file ? `in file ${target.file}` : "in a workflow file"}`;
    case "quotation":
      return `${target.claimScope ? `${target.claimScope}: ` : ""}source ${target.path ?? "<path>"} states: ${target.signals.map((signal) => `"${signal}"`).join(", ")}`;
  }
}

export interface ClaimSpec {
  claimId: string;
  questionId: string;
  /** The brief fact this claim asserts; absent for legacy FeatureSpec claims. */
  fact?: ClaimFactRef;
  subject: { repo: string; revision?: string };
  assertion: string;
  target?: ClaimTarget;
}

/** Pure assessor contract: no retrieval, mutation, or hidden policy state. */
export type ClaimAssessor = (
  claim: ClaimSpec,
  observations: readonly SourceObservation[],
) => ClaimAssessment;

/** Composite facts must be assessed against one repository and revision context. */
export const SAME_SUBJECT_RULE =
  "A composite claim binds to one repository and revision context; observations from different subjects cannot be combined.";

const exactSourceQuotationAssessor: ClaimAssessor = (claim, observations) => {
  const target = claim.target?.kind === "quotation" ? claim.target : undefined;
  const matching = observations.filter((observation) =>
    sameSubject(claim, observation) &&
    (!target?.claimScope || quotationScopeAllows(target, observation)),
  );
  let supporting: SourceObservation | undefined;
  let importOnly: SourceObservation | undefined;
  for (const observation of matching) {
    if (!isAssessableObservation(observation) || (target && !quotationScopeAllows(target, observation)) ||
        !observation.anchor || !isExactQuotationSupport(observation.anchor)) continue;
    const bound = boundAnchorRange(observation);
    if (!bound) continue;

    if (target) {
      if (target.path !== undefined && observation.path !== target.path) continue;
      const window = quotationSignalWindow(bound.excerpt, bound.start, bound.end);
      if (!containsQuotationSignals(window.text, target.signals) || !signalsNearby(window.text, target.signals)) continue;
      if (target.claimScope !== "advertised" && observation.kind === "repository_file" &&
          classifySourcePath(observation.path ?? "") !== undefined &&
          hasImportOnlySignal(bound.excerpt, window.start, window.end, target.signals)) {
        importOnly ??= observation;
        continue;
      }
    } else if (!observation.excerpt?.includes(claim.assertion)) {
      continue;
    }
    supporting = observation;
    break;
  }
  if (!supporting && importOnly) {
    return verdict(claim, "exact_source_quotation", "partial", [importOnly.id],
      "The source mentions a required signal only on import, use, require, or re-export lines; that is a lead, not evidence of implementation.",
      ["Import lines establish a reference, not behavior."],
      ["Read the file where the imported name is defined or used."], importOnly.origin);
  }
  const nonEngineOnly = matching.length > 0 && !matching.some(isAssessableObservation);
  const assessedObservation = supporting ?? matching.find(isAssessableObservation);
  const limitations = supporting ? ["Supports only that the source states the quoted text."] : [];
  if (supporting && target?.claimScope === "tested") {
    limitations.push("Supports published test assertions only; it does not establish that the tests ran or passed.");
  }
  if (supporting?.kind === "issue_proposal" && supporting.issueState === "closed") {
    limitations.push("The issue is closed; closure does not establish that the proposal shipped or was rejected.");
  }
  const status = supporting ? "supported" : matching.length === 0 || nonEngineOnly ? "not_assessed" : "unsupported";
  const rationale = supporting
    ? target
      ? "One same-subject source observation from the requested path contains every required quotation signal."
      : "The same-subject source observation contains the exact asserted quotation."
    : nonEngineOnly
      ? "Non-engine observations cannot produce engine-supported assessments."
      : matching.length === 0
      ? outOfScopeRationale(claim, observations)
      : "The same-subject observations did not pass the Phase 1 exact quotation policy for this assertion.";
  return verdict(claim, "exact_source_quotation", status,
    supporting ? [supporting.id] : matching.map((observation) => observation.id),
    rationale, limitations,
    supporting ? [] : ["Retrieve and validate a same-subject exact source quotation."],
    assessedObservation?.origin);
};

/**
 * Why no observation could be assessed. "No observation" is only true when
 * nothing was read for the subject; observations excluded by the claim scope
 * are named, with any file that states the signals as a lead.
 */
function outOfScopeRationale(claim: ClaimSpec, observations: readonly SourceObservation[]): string {
  const subject = observations.filter((observation) => sameSubject(claim, observation));
  if (subject.length === 0 || claim.target?.kind !== "quotation" || !claim.target.claimScope) {
    return "No observation was available for the claim's repository and revision context.";
  }
  const signals = claim.target.signals;
  const leads = subject.filter((observation) => {
    const bound = boundAnchorRange(observation);
    return bound && containsQuotationSignals(quotationSignalWindow(bound.excerpt, bound.start, bound.end).text, signals);
  }).map((observation) => observation.path ?? observation.id);
  return `${subject.length} observation(s) were read for this repository, but none is a source file in "${claim.target.claimScope}" scope` +
    (leads.length > 0 ? `; ${leads.slice(0, 3).join(", ")} state${leads.length === 1 ? "s" : ""} the signals outside that scope (a lead, not proof).` : ".");
}

const JS_IMPORT = /^\s*import\b(?!\s*[.(])/;
const JS_REEXPORT = /^\s*export\s+(?:type\s+)?[\{*]/;
const JS_MODULE_SOURCE = /\bfrom\s*(?:'[^']*'|"[^"]*")/;
const JS_BINDINGS = /^[\s\w${}*,]*$/;
const RUST_USE = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+[\w:]*\{/;
const SINGLE_IMPORT = /^\s*(?:from\s+[\w.]+\s+import\b|(?:pub(?:\([^)]*\))?\s+)?use\s+[\w:{}, *]+;|#include\b|(?:const|let|var)\s+[^=]+=\s*require\()/;
const MAX_IMPORT_LINES = 60;

/** Zero-based spans shared by the quotation assessor and excerpt cropper. */
export function importStatementSpans(lines: readonly string[]): Array<{ start: number; end: number } | undefined> {
  const spans: Array<{ start: number; end: number } | undefined> = Array(lines.length);
  for (let start = 0; start < lines.length; start += 1) {
    const opener = lines[start]!;
    const isImport = JS_IMPORT.test(opener);
    const isReexport = JS_REEXPORT.test(opener);
    const isRustUse = RUST_USE.test(opener);
    let end = isImport || SINGLE_IMPORT.test(opener) ? start : undefined;
    if (isImport || isReexport || isRustUse) {
      const limit = Math.min(lines.length, start + MAX_IMPORT_LINES);
      for (let index = start; index < limit; index += 1) {
        const line = lines[index]!;
        if (isRustUse ? /\}\s*;/.test(line) : JS_MODULE_SOURCE.test(line) || /^\s*import\s*['"]/.test(line)) {
          end = index;
          break;
        }
        const code = line.replace(/\/\/.*$/, "").trimEnd();
        if (code.endsWith(";")) {
          if (isImport && (index === start || JS_BINDINGS.test(code.slice(0, -1)))) end = index;
          break;
        }
        if (index > start && !isRustUse && !JS_BINDINGS.test(code)) break;
      }
    }
    if (end === undefined) continue;
    spans.fill({ start, end }, start, end + 1);
    start = end;
  }
  return spans;
}

function hasImportOnlySignal(excerpt: string, start: number, end: number, signals: readonly string[]): boolean {
  const lines = excerpt.split(/\r?\n/);
  // An import block can begin before the window, so classify lines before slicing.
  const importSpans = importStatementSpans(lines);
  const window = lines.slice(start, end);
  return signals.some((signal) => !window.some((line, index) => line.includes(signal) && importSpans[start + index] === undefined));
}

/** Maximum line distance from the citation and between related quotation signals. */
export const QUOTATION_SIGNAL_WINDOW_LINES = 12;

function quotationSignalWindow(excerpt: string, anchorStart: number, anchorEnd: number) {
  const lines = excerpt.split("\n");
  const start = Math.max(0, anchorStart - QUOTATION_SIGNAL_WINDOW_LINES);
  const end = Math.min(lines.length, anchorEnd + QUOTATION_SIGNAL_WINDOW_LINES);
  const text = lines.slice(start, end).join("\n");
  // Preserve line endings inside the window for exact matches.
  return { start, end, text: end < lines.length && text.endsWith("\r") ? text.slice(0, -1) : text };
}

function containsQuotationSignals(excerpt: string, signals: readonly string[]): boolean {
  return signals.length > 0 && signals.every((signal) => matchesQuotationSignal(excerpt, signal));
}

export function matchesQuotationSignal(text: string, signal: string): boolean {
  return signal.length > 0 && text.includes(signal);
}

/**
 * Several required signals must appear close together: two strings in
 * unrelated parts of one file (a "10,000" limit on one line, an API name 20
 * lines later) do not state a combined fact.
 */
function signalsNearby(excerpt: string, signals: readonly string[]): boolean {
  if (signals.length < 2) return true;
  const lines = excerpt.split(/\r?\n/);
  const positions = signals.map((signal) => lines.flatMap((line, index) => matchesQuotationSignal(line, signal) ? [index] : []));
  if (positions.some((list) => list.length === 0)) return false;
  // Any required signal can center the window, regardless of the order in the claim.
  return positions.flat().some((anchor) => positions.every((list) => list.some((index) => Math.abs(index - anchor) <= QUOTATION_SIGNAL_WINDOW_LINES)));
}

function isIgnoreFile(path: string): boolean {
  return /^\.(git|docker|npm|eslint|prettier|hg)ignore$/i.test(path.split("/").at(-1) ?? path);
}

function quotationScopeAllows(target: Extract<ClaimTarget, { kind: "quotation" }>, observation: SourceObservation): boolean {
  if (observation.kind === "issue_proposal") return target.claimScope === "proposed";
  if (target.claimScope === "proposed") return false;
  if (target.claimScope === "tested") {
    return observation.kind === "repository_file" && target.path !== undefined &&
      target.path === observation.path && !/[*?]/.test(target.path) && isTestSourcePath(target.path);
  }
  if (target.claimScope === "advertised") {
    return observation.kind === "documentation_page" ||
      observation.kind === "repository_file" && classifySourcePath(observation.path ?? "") === undefined;
  }
  if (target.claimScope === "implemented") {
    if (observation.kind !== "repository_file") return false;
    // An ignore file implements an ignore rule only when the claim names that file;
    // otherwise an incidental mention (e.g. `.ruff_cache/`) would prove unrelated tools.
    if (isIgnoreFile(observation.path ?? "")) return target.path !== undefined && target.path === observation.path;
    return classifySourcePath(observation.path ?? "") !== undefined;
  }
  // Repository documentation and historical files need an explicit advertised
  // label; implementation/config files remain usable for unscoped quotations.
  return observation.kind !== "repository_file" || classifySourcePath(observation.path ?? "") !== undefined;
}

function boundAnchorRange(observation: SourceObservation): { excerpt: string; start: number; end: number } | undefined {
  const anchor = observation.anchor;
  if (!anchor || anchor.repo !== observation.repo || anchor.path !== observation.path ||
      anchor.startLine === undefined || anchor.endLine === undefined ||
      observation.startLine === undefined || observation.endLine === undefined ||
      anchor.startLine < observation.startLine || anchor.endLine > observation.endLine ||
      (observation.resolvedRevision !== undefined && anchor.ref !== observation.resolvedRevision)) return undefined;
  const excerpt = observation.excerpt;
  if (excerpt === undefined || !anchor.matchText) return undefined;
  const excerptLines = excerpt.split(/\r?\n/);
  const start = anchor.startLine - observation.startLine;
  const end = anchor.endLine - observation.startLine + 1;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > excerptLines.length) return undefined;
  return excerptLines.slice(start, end).join("\n").includes(anchor.matchText) ? { excerpt, start, end } : undefined;
}

export const claimAssessorRegistry: Readonly<Record<string, ClaimAssessor>> = {
  exact_source_quotation: exactSourceQuotationAssessor,
  dependency_declaration: dependencyDeclarationAssessor,
  config_value: configValueAssessor,
  workflow_command: workflowCommandAssessor,
};
