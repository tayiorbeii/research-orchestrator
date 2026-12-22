import type { ProviderSearchCapabilities, SearchQualifier } from "../ports/EvidenceProvider.js";
import type { BriefFact, ResearchBrief, VocabularyTerm } from "../../schemas/researchBrief.js";
import type { BudgetLedger, CompileFailure, SearchProbeV2 } from "../../schemas/searchProbeV2.js";
import type { CodeSearchScope } from "../../schemas/searchProbe.js";
import { renderCodeSearchScope } from "../ports/searchCodeReceipt.js";
import { dedupeProbeTokens, isDistinctiveVocabularyTerm } from "./probeTerms.js";

type Question = ResearchBrief["questions"][number];
type Candidate = {
  question: Question;
  terms: VocabularyTerm[];
  qualifiers: string[];
  exactPath?: string;
  issueSearch?: boolean;
};

/** Compile brief intent to supported provider syntax while preserving scope. */
export function compileProbes(
  brief: ResearchBrief,
  capabilities: ProviderSearchCapabilities,
  ledger: BudgetLedger,
  options: { allowDegraded?: boolean } = {},
): { probes: SearchProbeV2[]; failures: CompileFailure[]; ledger: BudgetLedger } {
  const updatedLedger = structuredClone(ledger);
  const probes: SearchProbeV2[] = [];
  const failures: CompileFailure[] = [];
  let available = Math.max(0, ledger.limits.queryUnits - ledger.consumed.queryUnits - (ledger.reserved?.queryUnits ?? 0));
  const byQuestion = brief.questions.map((question) => candidatesFor(question, brief));
  const seen = new Set<string>();
  const schedule = (candidate: Candidate): boolean => {
    const { probe, failure } = compileOne(candidate, brief, capabilities, options.allowDegraded === true, probes.length);
    const key = JSON.stringify([candidate.question.id, candidate.issueSearch, probe?.providerArgs, probe?.codeScope,
      ...(probe ? [] : [candidate.terms.map(({ id }) => id), candidate.qualifiers, candidate.exactPath])]);
    if (seen.has(key)) return false;
    seen.add(key);
    if (failure && !probe) failures.push(failure);
    if (!probe) return false;
    if (available <= 0) {
      failures.push({ questionId: candidate.question.id, qualifier: "query_budget", reason: "not_attempted: no query units remain for this anchor", degraded: false });
      return false;
    }
    if (failure) failures.push(failure);
    probes.push(probe);
    available -= 1;
    updatedLedger.reserved = { queryUnits: (updatedLedger.reserved?.queryUnits ?? 0) + 1 };
    return true;
  };
  for (const { question, primary, combined } of byQuestion) {
    if (!question.required) continue;
    if (primary.length === 0 && combined.length === 0) {
      failures.push({ questionId: question.id, qualifier: "vocabulary", reason: "not_attempted: this required question has no associated search vocabulary", degraded: false });
      continue;
    }
    if (!primary.some(schedule)) combined.some(schedule);
  }
  for (const { combined } of byQuestion) combined.forEach(schedule);
  for (const { primary } of byQuestion) primary.forEach(schedule);
  return { probes, failures, ledger: updatedLedger };
}

function candidatesFor(question: Question, brief: ResearchBrief) {
  const facts = question.obligations.flatMap(({ facts }) => facts);
  const vocabulary = brief.vocabulary.filter((term) => term.questionIds.includes(question.id) &&
    term.relation !== "predecessor-of" && !(term.egress === "restricted" && !brief.egressPolicy?.allowRestrictedLocalTerms));
  const distinctive = vocabulary.filter(isDistinctiveVocabularyTerm);
  const meaningful = distinctive.filter((term) => !onlyMeaningfulCombined(term, facts));
  const anchors = meaningful.length ? meaningful : distinctive;
  const isPath = (term: VocabularyTerm) => facts.some((fact) => factPath(fact) === term.text);
  const terms = anchors.some((term) => !isPath(term)) ? anchors.filter((term) => !isPath(term)) : anchors;
  const primary = terms.flatMap((term) => {
    const matched = facts.filter((fact) => factTerms(fact).includes(term.text) || factPath(fact) === term.text);
    return matched.length ? matched.map((fact) => candidateFor(question, term, brief, fact)) : [candidateFor(question, term, brief)];
  });
  if (isProposedQuestion(question)) return { question, primary: primary.slice(0, 1).map((candidate) => ({ ...candidate, issueSearch: true })), combined: [] };
  if (brief.allowedSourceKinds.includes("issue_proposal") && primary[0]) primary.push({ ...primary[0], issueSearch: true });

  const combined = question.obligations.flatMap((obligation) => {
    const groups = new Map<string, Candidate>();
    const individual: Candidate[] = [];
    for (const fact of obligation.facts) {
      // Preserve each quotation's own conjunction even inside an any obligation.
      const signals = factTerms(fact);
      const matches = signals.map((signal) => vocabulary.find((term) => term.text === signal));
      if (!matches.every((term): term is VocabularyTerm => term !== undefined)) continue;
      const scoped = matches.map((term) => candidateFor(question, term, brief, fact));
      const first = scoped[0]!;
      const key = scopeKey(first);
      if (!scoped.every((candidate) => scopeKey(candidate) === key)) continue;
      const candidate = { ...first, terms: matches };
      if (matches.length > 1) individual.push(candidate);
      if (obligation.combine !== "all" || (!first.exactPath && fact.kind !== "quotation")) continue;
      const group = groups.get(key);
      if (group) group.terms.push(...matches);
      else groups.set(key, { ...candidate, terms: [...matches] });
    }
    return [...groups.values(), ...individual].map((candidate) => ({
      ...candidate, terms: [...new Map(candidate.terms.map((term) => [term.text, term])).values()],
    })).filter((candidate) => candidate.terms.length > 1);
  });
  return { question, primary, combined };
}

function factTerms(fact: BriefFact): string[] {
  switch (fact.kind) {
    case "quotation": return fact.signals;
    case "workflow": return [fact.command];
    case "config": return [fact.keyPath];
    case "dependency": return [fact.packageName];
  }
}

function factPath(fact: BriefFact): string | undefined {
  return fact.kind === "quotation" ? fact.path : fact.file;
}

/** Collect intended repository paths before scheduling or budget can discard a probe. */
export function intendedRepoPaths(brief: ResearchBrief): Map<string, Set<string>> {
  const byRepo = new Map<string, Set<string>>();
  for (const term of brief.vocabulary) {
    const qualifiers = (term.proposedQualifiers ?? []).map(parseQualifier);
    const repos = qualifiers.flatMap((qualifier) => qualifier?.name === "repo" ? [qualifier.value] : []);
    if (!repos.length) continue;
    const matchingFacts = brief.questions.filter(({ id }) => term.questionIds.includes(id))
      .flatMap(({ obligations }) => obligations.flatMap(({ facts }) => facts))
      .filter((fact) => factTerms(fact).includes(term.text) || factPath(fact) === term.text);
    const paths = matchingFacts.flatMap((fact) => {
      const path = factPath(fact);
      return path ? [path] : fact.kind === "workflow" ? [".github/workflows"] : [];
    });
    // Public projection needs the original scope even when the compiler
    // cannot represent it in a GitHub request.
    for (const qualifier of term.proposedQualifiers ?? []) {
      const path = /^(?:path|filename):([\s\S]+)$/i.exec(qualifier.trim())?.[1]?.trim();
      if (path) paths.push(path.replace(/^"([\s\S]*)"$/, "$1"));
    }
    for (const repo of repos) {
      const existing = byRepo.get(repo) ?? new Set<string>();
      for (const path of paths) existing.add(path);
      byRepo.set(repo, existing);
    }
  }
  return byRepo;
}

function candidateFor(question: Question, term: VocabularyTerm, brief: ResearchBrief, fact?: BriefFact): Candidate {
  const exactPath = fact && factPath(fact);
  const supplied = term.proposedQualifiers ?? [];
  if (term.kind === "repository_identity") return { question, terms: [term], qualifiers: supplied };
  if (exactPath !== undefined) {
    const slash = exactPath.lastIndexOf("/");
    return { question, terms: [term], exactPath, qualifiers: [
      ...(slash >= 0 ? [`path:${exactPath.slice(0, slash)}`] : []),
      `filename:${exactPath.slice(slash + 1)}`,
      ...supplied.filter((item) => !/^(path|filename):/i.test(item)),
    ] };
  }
  const qualifiers = [...supplied];
  if (fact?.kind === "workflow" && !supplied.some((item) => /^path:/i.test(item))) qualifiers.unshift("path:.github/workflows");
  const quotation = fact ? fact.kind === "quotation" : question.obligations.every(({ facts }) => facts.every(({ kind }) => kind === "quotation"));
  if (quotation && qualifiers.length === 0 && brief.languages?.length === 1) qualifiers.push(`language:${brief.languages[0]}`);
  return { question, terms: [term], qualifiers };
}

function scopeKey(candidate: Candidate): string {
  return JSON.stringify([candidate.exactPath, [...candidate.qualifiers].sort()]);
}

function onlyMeaningfulCombined(term: VocabularyTerm, facts: BriefFact[]): boolean {
  const naming = facts.filter((fact) => factTerms(fact).includes(term.text));
  return naming.length > 0 && /^[A-Za-z][a-z]{0,11}$/.test(term.text) &&
    naming.every((fact) => fact.kind === "quotation" && fact.signals.length > 1);
}

const qualifiers = new Set(["language", "path", "filename", "extension", "repo", "org"]);

function parseQualifier(input: string): CodeSearchScope["qualifiers"][number] | undefined {
  const match = /^([a-z]+):(.*)$/i.exec(input);
  if (!match) return undefined;
  const name = match[1]!.toLowerCase() as SearchQualifier;
  const value = match[2]!;
  // Legacy qualifiers can carry ordinary punctuation and quoted spaces, but
  // escapes, glob operators and query delimiters cannot reliably name a file.
  if (!qualifiers.has(name) || !value || value !== value.trim() || /[\p{Cc}\p{Cf}"\\:*?]|[^\S ]/u.test(value)) return undefined;
  if (name === "repo" && !/^[\w-]+\/[\w.-]+$/.test(value)) return undefined;
  return { name, value };
}

function compileOne(candidate: Candidate, brief: ResearchBrief, capabilities: ProviderSearchCapabilities, allowDegraded: boolean, index: number): { probe?: SearchProbeV2; failure?: CompileFailure } {
  const { question, terms, exactPath } = candidate;
  const term = terms[0]!;
  const endpoint = candidate.issueSearch ? "issueSearch" : term.kind === "repository_identity" ? "repoSearch" : "codeSearch";
  const fail = (qualifier: string, reason: string) => ({ failure: { questionId: question.id, qualifier, reason, degraded: false } });
  if (endpoint === "issueSearch" && !capabilities.issues) {
    return fail("source_access_unavailable", `Provider ${capabilities.capabilityVersion} cannot search issues; no absence claim was made.`);
  }
  if (endpoint !== "issueSearch" && !capabilities[endpoint]) return fail(endpoint, `Provider capability ${capabilities.capabilityVersion} does not support ${endpoint}.`);

  const intended = endpoint === "issueSearch" ? [] : [...new Set(candidate.qualifiers)].map(parseQualifier);
  if (!intended.every((item): item is NonNullable<typeof item> => item !== undefined) ||
    (endpoint === "codeSearch" && exactPath?.split("/").some((part) => !part || part === "." || part === ".."))) {
    return fail("unsupported_qualifier_value", "A planned scope cannot be expressed in legacy search syntax.");
  }
  const supported = endpoint === "issueSearch" ? [] : capabilities.supportedQualifiers[endpoint];
  const unsupported = intended.filter(({ name }) => !supported.includes(name));
  const dropExact = Boolean(exactPath && unsupported.some(({ name }) => name === "path" || name === "filename"));
  const omitted = intended.filter((qualifier) => unsupported.includes(qualifier) ||
    (dropExact && (qualifier.name === "path" || qualifier.name === "filename")));
  const dropped = omitted.map(({ name, value }) => `${name}:${value}`).join(" ");
  if (dropped && (!allowDegraded || omitted.some(({ name }) => name === "repo" || name === "org"))) {
    return fail(dropped, `Provider ${capabilities.capabilityVersion} does not support qualifier ${dropped}; intended scope was preserved without issuing a broader query.`);
  }
  const proposedSignals = candidate.issueSearch
    ? question.obligations.flatMap(({ facts }) => facts.flatMap((fact) => fact.kind === "quotation"
      ? fact.signals.filter((signal) => !brief.vocabulary.some((item) => item.text === signal && item.questionIds.includes(question.id) &&
        item.egress === "restricted" && !brief.egressPolicy?.allowRestrictedLocalTerms))
      : []))
    : [];
  const queryText = dedupeProbeTokens((proposedSignals.length ? proposedSignals : terms.map(({ text }) => text)).join(" "));
  const scope: CodeSearchScope = {
    text: queryText, qualifiers: intended.filter((qualifier) => !omitted.includes(qualifier)),
    ...(endpoint === "codeSearch" && exactPath ? { exactPath } : {}),
  };
  const query = renderCodeSearchScope(scope);
  const providerArgs = { endpoint, query, ...Object.fromEntries(scope.qualifiers.map(({ name, value }) => [name, value])) };
  const actual = scope.qualifiers.length ? renderCodeSearchScope({ ...scope, text: "" }).trim() : `none (unqualified query "${query}")`;
  const rationale = terms.length > 1
    ? `Search for compatible quotation signals together (${queryText}) for question ${question.id}.`
    : `Search for question-scoped anchor ${queryText}${term.relation === "alternative-to" ? " as an alternative mechanism" : ""} for question ${question.id}.`;
  const probe: SearchProbeV2 = {
    id: `p-${slug(question.id)}-${slug(term.id)}-${index + 1}`,
    questionIds: [question.id],
    mechanismIds: term.mechanismId ? [term.mechanismId] : brief.mechanisms.filter((mechanism) => mechanism.questionIds.includes(question.id)).map(({ id }) => id),
    termIds: terms.map(({ id }) => id),
    purpose: "discovery", intent: question.statement, providerQuery: query, providerArgs,
    ...(endpoint === "codeSearch" ? { codeScope: scope } : {}),
    expectedSourceKinds: brief.allowedSourceKinds, expectedPaths: exactPath ? [exactPath] : [],
    capabilityVersion: capabilities.capabilityVersion,
    rationale: dropped
      ? `${terms.length > 1 ? rationale + " " : ""}Degraded from intended qualifier ${dropped}; actual query omits that scope. Intended scope: ${dropped}. Actual scope: ${actual}.`
      : rationale,
    alternativesLeftOpen: dropped ? [`The intended qualifier ${dropped} remains unresolved.`] : [],
    predecessorProbeIds: [],
  };
  return { probe, ...(dropped ? { failure: { questionId: question.id, qualifier: dropped, probeId: probe.id, reason: `Degraded query explicitly omits unsupported scope; intended scope ${dropped}, actual scope: ${actual}.`, degraded: true } } : {}) };
}

function isProposedQuestion(question: Question): boolean {
  return question.obligations.some(({ facts }) => facts.some((fact) => fact.kind === "quotation" && fact.claimScope === "proposed"));
}

function slug(value: string): string { return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "term"; }
