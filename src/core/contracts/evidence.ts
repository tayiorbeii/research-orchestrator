import { Effect, Schema } from "effect";
import { defineContract, implement } from "../../capability/index.js";
import { normalizeFeatureSpec } from "../normalizeFeatureSpec.js";
import { EvidenceProviderPort } from "../ports/EvidenceProvider.js";
import { CacheStorePort } from "../ports/CacheStore.js";
import { CodeIndexPort, RepoMaterializerPort } from "../ports/CodeIndex.js";
import { RepoExplainerPort } from "../ports/RepoExplainer.js";
import {
  markObservedRepoVisibility,
  readObservedRepoVisibility,
  ResearchRuntimePort,
} from "../ports/ResearchRuntime.js";
import { attempt, jsonOutput, capabilityFailure, capabilityFailureSchema } from "./failure.js";

const failure = capabilityFailureSchema;
const readOnly = { readOnly: true, idempotent: true, openWorld: true };
const optional = Schema.optionalKey;
const query = Schema.NonEmptyString;
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const repo = Schema.String.check(
  Schema.isPattern(/^[\w.-]+\/[\w.-]+$/),
  Schema.makeFilter((name) => !name.split("/").some((part) => part === "." || part === "..") || "Use a GitHub owner/name."),
);
const ref = optional(Schema.NonEmptyString);
const path = Schema.NonEmptyString;
const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/i));
const openObject = Schema.Record(Schema.String, Schema.Unknown);
const issueProposalOutput = Schema.Struct({
  repo: Schema.String,
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  url: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

export const searchCodeContract = defineContract("gh.searchCode", {
  description: "Search GitHub code using a GitHub search query.",
  input: Schema.Struct({ query, limit: optional(positive) }),
  output: Schema.Struct({ results: Schema.Array(Schema.Struct({
    repo: Schema.String, path: Schema.String, probeId: Schema.String,
    branch: optional(Schema.String), line: optional(Schema.Number), snippet: optional(Schema.String),
    truncated: optional(Schema.Boolean), visibility: optional(Schema.Literals(["public", "private", "internal"])),
  })) }),
  failure, annotations: readOnly,
});
export const searchReposContract = defineContract("gh.searchRepos", {
  description: "Search GitHub repositories.",
  input: Schema.Struct({ query, language: optional(Schema.String), maxResults: optional(positive) }),
  output: Schema.Struct({ results: Schema.Array(Schema.Struct({
    repo: Schema.String, url: optional(Schema.String), description: optional(Schema.String),
    stars: optional(Schema.Number), archived: optional(Schema.Boolean), pushedAt: optional(Schema.String),
    visibility: optional(Schema.Literals(["public", "private", "internal"])),
  })) }),
  failure, annotations: readOnly,
});
export const getFileContract = defineContract("gh.getFile", {
  description: "Read a GitHub file, line range, matching excerpt, or symbol list.",
  input: Schema.Struct({
    repo, path, ref,
    startLine: optional(positive), endLine: optional(positive),
    match: optional(Schema.NonEmptyString), view: optional(Schema.Literals(["raw", "slice", "symbols"])),
  }).check(Schema.makeFilter(({ startLine, endLine }) =>
    endLine === undefined || startLine === undefined || endLine >= startLine || "endLine must be at least startLine.",
  )),
  output: openObject, failure, annotations: readOnly,
});
export const getTreeContract = defineContract("gh.getTree", {
  description: "List files in a GitHub repository tree.",
  input: Schema.Struct({ repo, ref }), output: openObject, failure, annotations: readOnly,
});
export const getPrContract = defineContract("gh.getPr", {
  description: "Read a GitHub pull request and its changed files.",
  input: Schema.Struct({ repo, number: positive }), output: openObject, failure, annotations: readOnly,
});
export const searchIssuesContract = defineContract("gh.searchIssues", {
  description: "Search GitHub issues using a GitHub search query.",
  input: Schema.Struct({ query, repo: optional(repo), maxResults: optional(positive) }),
  output: Schema.Struct({ results: Schema.Array(issueProposalOutput) }),
  failure, annotations: readOnly,
});
export const getIssueContract = defineContract("gh.getIssue", {
  description: "Read a GitHub issue by repository and issue number.",
  input: Schema.Struct({ repo, number: positive }),
  output: issueProposalOutput,
  failure, annotations: readOnly,
});
export const explainContract = defineContract("repo.explain", {
  description:
    "Get DeepWiki-sourced unverified orientation for a confirmed public repository question via ask_question, with evidence status and GitHub source verification guidance.",
  input: Schema.Struct({ repo, question: Schema.NonEmptyString, ref }),
  output: openObject, failure, annotations: readOnly,
});
export const repoMapContract = defineContract("repo.map", {
  description: "Build a PageRank-ranked AST repository map for a local directory or a GitHub repository at a pinned commit.",
  input: Schema.Struct({
    path: optional(path),
    repo: optional(repo),
    ref: optional(sha),
    focusPaths: optional(Schema.Array(Schema.NonEmptyString)),
    queryTerms: optional(Schema.Array(Schema.NonEmptyString)),
    maxLines: optional(positive),
    maxTokens: optional(positive),
  }).check(
    Schema.makeFilter((input) => (input.path ? !input.repo && !input.ref : !!input.repo && !!input.ref) ||
      "Provide path alone or repo with a full 40-character commit SHA."),
  ),
  output: openObject, failure, annotations: readOnly,
});
export const callGraphContract = defineContract("repo.callGraph", {
  description: "Index the call graph of a local directory or a GitHub repository at a pinned commit.",
  input: Schema.Struct({ path: optional(path), repo: optional(repo), ref: optional(sha) }).check(
    Schema.makeFilter((input) => (input.path ? !input.repo && !input.ref : !!input.repo && !!input.ref) ||
      "Provide path alone or repo with a full 40-character commit SHA."),
  ),
  output: openObject, failure, annotations: readOnly,
});
export const clearCacheContract = defineContract("cache.clear", {
  description: "Clear cached evidence. includeQuota also clears quota records for all repositories.",
  input: Schema.Struct({ repo: optional(repo), includeQuota: optional(Schema.Boolean) }),
  output: Schema.Struct({ cleared: Schema.Boolean, repo: optional(Schema.String), includeQuota: Schema.Boolean }),
  failure, annotations: { destructive: true, idempotent: true },
});

const github = Effect.gen(function* () {
  const provider = yield* EvidenceProviderPort;
  if (provider) return provider;
  const runtime = yield* ResearchRuntimePort;
  return yield* runtime.evidence({ mode: "github" }).pipe(Effect.mapError(capabilityFailure));
});

export const searchCodeCapability = implement(searchCodeContract, ({ query, limit = 30 }) =>
  Effect.gen(function* () {
    const provider = yield* github;
    const rows = yield* attempt(() => provider.searchCode([{ id: "search-code", kind: "high_precision", query, rationale: "Direct GitHub code search.", expectedSignals: [] }], { limit }));
    return jsonOutput({ results: rows.slice(0, limit).map(({ raw, ...result }) => result) });
  }).pipe(Effect.scoped),
);
export const searchReposCapability = implement(searchReposContract, (input) =>
  Effect.gen(function* () {
    const provider = yield* github;
    return jsonOutput({ results: yield* attempt(() => provider.searchRepos({ ...input })) });
  }).pipe(Effect.scoped),
);
export const getFileCapability = implement(getFileContract, ({ match, ...input }) =>
  Effect.gen(function* () {
    const provider = yield* github;
    const file = yield* attempt(() => provider.getFile({ ...input, ...(match === undefined ? {} : { matchString: match }) }));
    const observed = readObservedRepoVisibility(file);
    const normalized = file.errorKind === "not_found" && "content" in file
      ? (() => {
          const { content: _discarded, ...rest } = file;
          return jsonOutput(rest);
        })()
      : jsonOutput({ ...file });
    return observed ? markObservedRepoVisibility(normalized, observed) : normalized;
  }).pipe(Effect.scoped),
);
export const getTreeCapability = implement(getTreeContract, (input) =>
  Effect.gen(function* () {
    const provider = yield* github;
    const getTree = provider.getRepoTree?.bind(provider);
    if (!getTree) return yield* Effect.fail(unsupported("Repository trees"));
    return jsonOutput({ ...yield* attempt(() => getTree(input)) });
  }).pipe(Effect.scoped),
);
export const getPrCapability = implement(getPrContract, (input) =>
  Effect.gen(function* () {
    const provider = yield* github;
    const getPr = provider.getPullRequest?.bind(provider);
    if (!getPr) return yield* Effect.fail(unsupported("Pull request details"));
    return jsonOutput({ ...yield* attempt(() => getPr(input)) });
  }).pipe(Effect.scoped),
);
export const searchIssuesCapability = implement(searchIssuesContract, ({ query, repo: targetRepo, maxResults = 30 }) =>
  Effect.gen(function* () {
    const provider = yield* github;
    const searchIssues = provider.searchIssues?.bind(provider);
    if (!searchIssues) return yield* Effect.fail(unsupported("Issue search"));
    const results = yield* attempt(() => searchIssues({
      query, ...(targetRepo ? { repo: targetRepo } : {}), maxResults,
    }));
    return jsonOutput({ results });
  }).pipe(Effect.scoped),
);
export const getIssueCapability = implement(getIssueContract, (input) =>
  Effect.gen(function* () {
    const provider = yield* github;
    const getIssue = provider.getIssue?.bind(provider);
    if (!getIssue) return yield* Effect.fail(unsupported("Issue details"));
    return jsonOutput(yield* attempt(() => getIssue(input)));
  }).pipe(Effect.scoped),
);
export const explainCapability = implement(explainContract, (input) =>
  Effect.gen(function* () {
    const explainer = yield* RepoExplainerPort;
    if (!explainer) return yield* Effect.fail(unsupported("Repository orientation"));
    return jsonOutput({ ...yield* attempt((signal) => explainer.explain({
      repo: { repo: input.repo, ref: input.ref },
      feature: normalizeFeatureSpec(input.question),
      questions: [input.question],
      signal,
      ...(input.ref ? { freshnessPolicy: { requireCommitCheck: true } } : {}),
    })) });
  }),
);
export const repoMapCapability = implement(repoMapContract, (input) =>
  Effect.gen(function* () {
    const codeIndex = yield* CodeIndexPort;
    const materializer = yield* RepoMaterializerPort;
    if (!codeIndex || !materializer) return yield* Effect.fail(unsupported("Repository maps"));
    const checkout = yield* materializer.materialize(input.path
      ? { repo: input.path, localPath: input.path }
      : { repo: `https://github.com/${input.repo}.git`, ref: input.ref }).pipe(
      Effect.mapError((error) => capabilityFailure(error, "The repository could not be opened at the requested revision.")),
    );
    const mapped = yield* codeIndex.mapRepo(checkout, {
      ...(input.focusPaths ? { focusPaths: input.focusPaths } : {}),
      ...(input.queryTerms ? { queryTerms: input.queryTerms } : {}),
      ...(input.maxLines !== undefined ? { maxLines: input.maxLines } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
    }).pipe(
      Effect.mapError((error) => capabilityFailure(error, "The repository could not be mapped.")),
    );
    return jsonOutput({ ...mapped, revision: checkout.revision });
  }).pipe(Effect.scoped),
);
export const callGraphCapability = implement(callGraphContract, (input) =>
  Effect.gen(function* () {
    const codeIndex = yield* CodeIndexPort;
    const materializer = yield* RepoMaterializerPort;
    if (!codeIndex || !materializer) return yield* Effect.fail(unsupported("Repository call graphs"));
    const checkout = yield* materializer.materialize(input.path
      ? { repo: input.path, localPath: input.path }
      : { repo: `https://github.com/${input.repo}.git`, ref: input.ref }).pipe(
      Effect.mapError((error) => capabilityFailure(error, "The repository could not be opened at the requested revision.")),
    );
    const graph = yield* codeIndex.callGraph(checkout).pipe(
      Effect.mapError((error) => capabilityFailure(error, "The repository could not be indexed.")),
    );
    return jsonOutput({ ...graph, revision: checkout.revision });
  }).pipe(Effect.scoped),
);
export const clearCacheCapability = implement(clearCacheContract, (input) =>
  Effect.gen(function* () {
    const injected = yield* CacheStorePort;
    const store = injected ?? (yield* ResearchRuntimePort.pipe(
      Effect.flatMap((runtime) => runtime.cache()),
      Effect.mapError((error) => capabilityFailure(error, "The evidence cache could not be opened.")),
    ));
    yield* store.clear(input).pipe(Effect.mapError((error) => capabilityFailure(error, "The evidence cache could not be cleared.")));
    return { cleared: true, includeQuota: input.includeQuota ?? false, ...(input.repo ? { repo: input.repo } : {}) };
  }).pipe(Effect.scoped),
);

function unsupported(feature: string) {
  return { code: "provider_not_configured", message: `${feature} is unavailable with the configured provider.`, recoverable: true };
}
