import { ResearchError } from "../../core/errors.js";
import type { PullRequestDetail, PullRequestFile, PullRequestQuery, PullRequestSummary } from "../../core/ports/EvidenceProvider.js";
import { GhApi, GhRateLimitError, jsonResponse, limitResults, repositoryPath, type SearchResponse } from "./ghApi.js";

const MAX_PR_FILES = 3_000;
const PAGE_SIZE = 100;
const SUMMARY = "number title state url createdAt updatedAt mergedAt repository { nameWithOwner }";
const PAGE = "pageInfo { hasNextPage endCursor }";
const DETAILS = `
  query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        ${SUMMARY} body baseRefName headRefName baseRefOid headRefOid changedFiles
        files(first: ${PAGE_SIZE}, after: $cursor) {
          totalCount nodes { path changeType additions deletions } ${PAGE}
        }
      }
    }
  }`;
const SEARCH = `
  query($search: String!, $first: Int!, $cursor: String) {
    search(query: $search, type: ISSUE, first: $first, after: $cursor) {
      nodes { ... on PullRequest { ${SUMMARY} } } ${PAGE}
    }
  }`;

interface GraphSummary {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  url: string;
  createdAt: string;
  updatedAt: string;
  mergedAt?: string | null;
  repository?: { nameWithOwner: string };
}

interface GraphFile {
  path: string;
  changeType: string;
  additions: number;
  deletions: number;
}

interface GraphConnection<T> {
  nodes?: Array<T | null> | null;
  totalCount?: number;
  pageInfo?: { hasNextPage: boolean; endCursor?: string | null };
}

interface GraphDetail extends GraphSummary {
  body: string;
  baseRefName: string;
  headRefName: string;
  baseRefOid: string;
  headRefOid: string;
  changedFiles: number;
  files?: GraphConnection<GraphFile> | null;
}

interface RestSummary {
  number: number;
  title: string;
  state: "open" | "closed";
  html_url: string;
  created_at: string;
  updated_at: string;
  merged_at?: string | null;
  repository_url?: string;
  pull_request?: { merged_at?: string | null };
}

interface RestDetail extends RestSummary {
  body?: string | null;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
  changed_files?: number;
}

interface RestFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export class GhPullRequests {
  constructor(private readonly api: GhApi) {}

  async get(repo: string, number: number): Promise<PullRequestDetail> {
    const path = `${repositoryPath(repo)}/pulls/${number}`;
    return withRestFallback(
      async () => {
        let details: GraphDetail | undefined;
        const files = await graphPages(MAX_PR_FILES, async (cursor) => {
          const data = await this.graph<{ repository?: { pullRequest?: GraphDetail | null } }>(
            DETAILS, [...repoVariables(repo), "-F", `number=${number}`], cursor,
          );
          const pr = data.repository?.pullRequest;
          if (!pr || !pr.files || !pr.baseRefOid || !pr.headRefOid || !Number.isSafeInteger(pr.changedFiles)
              || pr.changedFiles > MAX_PR_FILES || pr.files.totalCount !== pr.changedFiles
              || details && (pr.headRefOid !== details.headRefOid || pr.baseRefOid !== details.baseRefOid)) {
            throw incompleteGraphPullRequest();
          }
          details ??= pr;
          return pr.files;
        });
        if (!details || files.length !== details.changedFiles || new Set(files.map((file) => file.path)).size !== files.length
            || files.some((file) => !file.path || !file.changeType || file.changeType === "RENAMED")) {
          throw incompleteGraphPullRequest();
        }
        return {
          ...graphSummary(details, repo), body: details.body, baseRef: details.baseRefName, headRef: details.headRefName,
          baseSha: details.baseRefOid, headSha: details.headRefOid, files: files.map(graphFile),
        };
      },
      async () => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const prBefore = await this.api.json<RestDetail>(path);
          if (!prBefore.base?.sha || !prBefore.head?.sha) {
            throw new ResearchError("incomplete_results", "GitHub returned incomplete pull request metadata.");
          }
          if (prBefore.changed_files !== undefined && prBefore.changed_files > MAX_PR_FILES) {
            throw new ResearchError("incomplete_results", "The pull request exceeds GitHub's 3,000-file REST limit.");
          }
          const files = await this.restPages<RestFile>(`${path}/files`, MAX_PR_FILES);
          const prAfter = await this.api.json<RestDetail>(path);
          if (!prAfter.base?.sha || !prAfter.head?.sha
              || prAfter.base.sha !== prBefore.base.sha
              || prAfter.head.sha !== prBefore.head.sha
              || prAfter.changed_files !== prBefore.changed_files) {
            if (attempt === 0) continue;
            throw new ResearchError("incomplete_results", "GitHub pull request commits changed while reading changed files.");
          }
          if (prAfter.changed_files !== undefined && files.length !== prAfter.changed_files
              || new Set(files.map((file) => file.filename)).size !== files.length) {
            throw new ResearchError("incomplete_results", "GitHub returned an incomplete pull request file list.");
          }
          return {
            ...restSummary(prAfter, repo), body: prAfter.body ?? "", baseRef: prAfter.base.ref, headRef: prAfter.head.ref,
            baseSha: prAfter.base.sha, headSha: prAfter.head.sha,
            files: files.map(({ filename, previous_filename, status, additions, deletions, patch }) => ({
              path: filename, previousPath: previous_filename, status, additions, deletions, patch,
            })),
          };
        }
        throw new ResearchError("incomplete_results", "GitHub pull request commits changed while reading changed files.");
      },
    );
  }

  async list(input: PullRequestQuery & { repo: string }): Promise<PullRequestSummary[]> {
    const path = `${repositoryPath(input.repo)}/pulls`;
    if (input.query?.trim()) return this.search({ ...input, query: input.query });
    const count = limitResults(input.maxResults, 30);
    if (count === 0) return [];
    const state = input.state === "open" ? ", states: [OPEN]" : input.state === "closed" ? ", states: [CLOSED, MERGED]" : "";
    const query = `
      query($owner: String!, $name: String!, $first: Int!, $cursor: String) {
        repository(owner: $owner, name: $name) {
          pullRequests(first: $first, after: $cursor${state}, orderBy: {field: CREATED_AT, direction: DESC}) {
            nodes { ${SUMMARY} } ${PAGE}
          }
        }
      }`;
    return withRestFallback(
      async () => {
        const rows = await graphPages(count, async (cursor, first) => {
          const data = await this.graph<{ repository?: { pullRequests?: GraphConnection<GraphSummary> } }>(
            query, [...repoVariables(input.repo), "-F", `first=${first}`], cursor,
          );
          return data.repository?.pullRequests;
        });
        return rows.map((row) => graphSummary(row, input.repo));
      },
      async () => {
        const args = ["--method", "GET", "-f", `state=${input.state ?? "all"}`, "-f", "sort=created", "-f", "direction=desc"];
        return (await this.restPages<RestSummary>(path, count, args)).map((row) => restSummary(row, input.repo));
      },
    );
  }

  async search(input: PullRequestQuery & { query: string }): Promise<PullRequestSummary[]> {
    if (input.repo) repositoryPath(input.repo);
    const count = limitResults(input.maxResults, 30);
    if (count === 0) return [];
    const query = [
      input.query.trim(), input.repo ? `repo:${input.repo}` : "",
      input.state && input.state !== "all" ? `is:${input.state}` : "", "is:pr",
    ].filter(Boolean).join(" ");
    return withRestFallback(
      async () => {
        const rows = await graphPages(count, async (cursor, first) => {
          const data = await this.graph<{ search?: GraphConnection<GraphSummary> }>(
            SEARCH, ["-f", `search=${query}`, "-F", `first=${first}`], cursor,
          );
          return data.search;
        });
        return rows.map((row) => graphSummary(row, input.repo));
      },
      async () => {
        const size = Math.min(PAGE_SIZE, count);
        const result: PullRequestSummary[] = [];
        for (let page = 1; (page - 1) * size < 1_000 && result.length < count; page += 1) {
          const frame = await this.api.request("search/issues", [
            "--method", "GET", "-f", `q=${query}`, "-f", `per_page=${size}`, "-f", `page=${page}`,
          ], "search");
          const { items } = jsonResponse<SearchResponse<RestSummary>>(frame);
          for (const row of items ?? []) {
            if (row.pull_request) result.push(restSummary(row, input.repo));
          }
          if (!hasNext(frame.headers.link)) break;
        }
        return result.slice(0, count);
      },
    );
  }

  private async graph<T>(query: string, variables: string[], cursor?: string): Promise<T> {
    const args = ["-f", `query=${query}`, ...variables];
    if (cursor !== undefined) args.push("-f", `cursor=${cursor}`);
    const result = await this.api.json<{ data?: T | null; errors?: Array<{ type?: string }> }>("graphql", args, "graphql");
    if (result.errors?.some((error) => error.type === "RATE_LIMITED")) {
      throw new GhRateLimitError({ resource: "graphql" });
    }
    if (result.errors?.length || !result.data) {
      throw new ResearchError("incomplete_results", "GitHub GraphQL returned an incomplete response.");
    }
    return result.data;
  }

  private async restPages<T>(path: string, limit: number, args: string[] = ["--method", "GET"]): Promise<T[]> {
    const size = Math.min(limit, PAGE_SIZE);
    const results: T[] = [];
    for (let page = 1; page <= Math.ceil(limit / size); page += 1) {
      const frame = await this.api.request(path, [...args, "-f", `per_page=${size}`, "-f", `page=${page}`]);
      const rows = jsonResponse<T[]>(frame);
      if (!Array.isArray(rows)) throw new ResearchError("incomplete_results", "GitHub did not return a list.");
      results.push(...rows);
      if (!hasNext(frame.headers.link)) break;
    }
    return results.slice(0, limit);
  }
}

function hasNext(link?: string): boolean {
  return /;\s*rel="next"(?:\s*[;,]|\s*$)/.test(link ?? "");
}

function repoVariables(repo: string): string[] {
  const [owner, name] = repo.split("/");
  return ["-f", `owner=${owner}`, "-f", `name=${name}`];
}

async function withRestFallback<T>(graph: () => Promise<T>, rest: () => Promise<T>): Promise<T> {
  try {
    return await graph();
  } catch (error) {
    if (!(error instanceof ResearchError) || error.code !== "incomplete_results" && error.code !== "access_denied") throw error;
    return rest();
  }
}

async function graphPages<T>(
  limit: number, load: (cursor: string | undefined, first: number) => Promise<GraphConnection<T> | null | undefined>,
): Promise<T[]> {
  const results: T[] = [];
  const cursors = new Set<string>();
  const size = Math.min(limit, PAGE_SIZE);
  let cursor: string | undefined;
  const pageBudget = Math.max(5, Math.ceil(limit / size) * 2);
  for (let page = 0; page < pageBudget; page += 1) {
    const connection = await load(cursor, Math.min(size, limit - results.length));
    const info = connection?.pageInfo;
    if (!Array.isArray(connection?.nodes) || !info || typeof info.hasNextPage !== "boolean"
        || connection.nodes.some((node) => node === null)) break;
    results.push(...connection.nodes as T[]);
    if (!info.hasNextPage || results.length >= limit) return results.slice(0, limit);
    if (!info.endCursor || cursors.has(info.endCursor) || connection.nodes.length === 0) break;
    cursors.add(info.endCursor);
    cursor = info.endCursor;
  }
  throw new ResearchError("incomplete_results", "GitHub GraphQL pagination did not complete.");
}

function incompleteGraphPullRequest(): ResearchError {
  return new ResearchError("incomplete_results", "GitHub GraphQL did not return the complete pull request diff metadata.");
}

function graphSummary(row: GraphSummary, repo?: string): PullRequestSummary {
  const identified = row?.repository?.nameWithOwner ?? repo;
  if (!identified || !row?.number || !row.url) {
    throw new ResearchError("incomplete_results", "GitHub GraphQL returned an incomplete pull request.");
  }
  return {
    repo: identified, number: row.number, title: row.title, state: row.state === "OPEN" ? "open" : "closed",
    url: row.url, createdAt: row.createdAt, updatedAt: row.updatedAt, mergedAt: row.mergedAt ?? undefined,
  };
}

function graphFile(file: GraphFile): PullRequestFile {
  return {
    path: file.path, status: file.changeType === "DELETED" ? "removed" : file.changeType.toLowerCase(),
    additions: file.additions, deletions: file.deletions,
  };
}

function restSummary(row: RestSummary, repo?: string): PullRequestSummary {
  return {
    repo: repo ?? /\/repos\/([^/]+\/[^/]+)$/.exec(row.repository_url ?? "")?.[1] ?? "",
    number: row.number, title: row.title, state: row.state, url: row.html_url,
    createdAt: row.created_at, updatedAt: row.updated_at, mergedAt: row.merged_at ?? row.pull_request?.merged_at ?? undefined,
  };
}
