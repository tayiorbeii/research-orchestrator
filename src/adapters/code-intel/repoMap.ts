import { posix } from "node:path";
import type { MaterializedRepo, RepoMapResult } from "../../core/ports/CodeIndex.js";
import { indexAstSources, type IndexedAstFile } from "./astIndex.js";
import { isSourcePath, readRepoSources } from "./sourceFiles.js";

export interface RepoMapOptions {
  focusPaths?: readonly string[];
  queryTerms?: readonly string[];
  maxLines?: number;
  maxTokens?: number;
}

export interface RankedRepoMapResult extends RepoMapResult {
  repo: string;
  sha: string;
  files: Array<IndexedAstFile & { rank: number }>;
  truncated: boolean;
  lines: string[];
  rendered: string;
}

const SOURCE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx|py)$/i;

function modulePath(path: string): string {
  return path.replace(SOURCE_EXTENSION, "");
}

function moduleCandidates(path: string, specifier: string): string[] {
  if (path.endsWith(".py")) {
    const prefix = /^\.+/.exec(specifier)?.[0].length ?? 0;
    let directory = prefix ? posix.dirname(path) : "";
    for (let depth = 1; depth < prefix; depth++) directory = posix.dirname(directory);
    const base = posix.join(directory, specifier.slice(prefix).replaceAll(".", "/"));
    return [base, posix.join(base, "__init__")];
  }
  if (!specifier.startsWith(".")) return [];
  const base = modulePath(posix.join(posix.dirname(path), specifier));
  return [base, posix.join(base, "index")];
}

export function resolveIndexedModule(
  path: string,
  specifier: string,
  pathsByModule: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
  for (const candidate of moduleCandidates(path, specifier)) {
    const matches = pathsByModule.get(candidate);
    if (matches?.length) return matches;
  }
  return [];
}

export function indexModulePaths(files: readonly IndexedAstFile[]): Map<string, string[]> {
  const paths = new Map<string, string[]>();
  for (const { path } of files) {
    const module = modulePath(path);
    const matches = paths.get(module);
    if (matches) matches.push(path);
    else paths.set(module, [path]);
  }
  return paths;
}

function referenceGraph(files: readonly IndexedAstFile[]): Map<string, Map<string, number>> {
  const pathsByModule = indexModulePaths(files);
  const definingPaths = new Map<string, Set<string>>();
  for (const file of files) {
    for (const symbol of file.symbols) {
      if (!symbol.exported) continue;
      const paths = definingPaths.get(symbol.name) ?? new Set<string>();
      paths.add(file.path);
      definingPaths.set(symbol.name, paths);
    }
  }

  const graph = new Map<string, Map<string, number>>();
  for (const file of files) {
    const edges = new Map<string, number>();
    graph.set(file.path, edges);
    function addEdge(path: string, weight: number) {
      if (path !== file.path) edges.set(path, (edges.get(path) ?? 0) + weight);
    }
    for (const entry of file.imports) {
      const targets = resolveIndexedModule(file.path, entry.module, pathsByModule);
      for (const target of targets) addEdge(target, 3 / targets.length);
    }
    for (const name of new Set([...file.identifiers, ...file.imports.flatMap((entry) => entry.identifiers)])) {
      const paths = definingPaths.get(name);
      if (paths) for (const path of paths) addEdge(path, 1 / paths.size);
    }
  }
  return graph;
}

/** File-level personalization and weighted definition edges inspired by Aider's repo map (5dc9490b). */
function pageRank(graph: Map<string, Map<string, number>>, weights: Map<string, number>): Map<string, number> {
  const total = [...weights.values()].reduce((sum, weight) => sum + weight, 0);
  const seeds = new Map([...weights].map(([path, weight]) => [path, weight / total]));
  const outgoing = new Map([...graph].map(([path, edges]) =>
    [path, [...edges.values()].reduce((sum, weight) => sum + weight, 0)]));
  const damping = 0.85;
  let ranks = seeds;
  for (let iteration = 0; iteration < 100; iteration++) {
    let dangling = 0;
    for (const [path, value] of ranks) if (!outgoing.get(path)) dangling += value;
    const next = new Map([...seeds].map(([path, seed]) => [path, seed * (1 - damping + damping * dangling)]));
    for (const [path, edges] of graph) {
      for (const [target, weight] of edges) {
        next.set(target, next.get(target)! + damping * ranks.get(path)! * weight / outgoing.get(path)!);
      }
    }
    const delta = [...next].reduce((sum, [path, value]) => sum + Math.abs(value - ranks.get(path)!), 0);
    ranks = next;
    if (delta < 1e-9) break;
  }
  return ranks;
}

export async function mapRepo(repo: MaterializedRepo, options: RepoMapOptions = {}): Promise<RankedRepoMapResult> {
  const files = await indexAstSources(await readRepoSources(repo, isSourcePath, { bestEffort: true }));
  const focuses = new Set(options.focusPaths ?? []);
  const terms = [...new Set(options.queryTerms?.map((term) => term.trim().toLowerCase()).filter(Boolean))];
  const matchCount = (value: string) => terms.filter((term) => value.toLowerCase().includes(term)).length;
  const weights = new Map(files.map(({ path, symbols }) => [
    path, 1 + 12 * Number(focuses.has(path)) + 5 * (matchCount(path) + Math.max(0, ...symbols.map(({ name }) => matchCount(name)))),
  ]));
  const ranks = pageRank(referenceGraph(files), weights);
  const ranked = files.map((file) => ({ ...file, rank: ranks.get(file.path)! }))
    .sort((a, b) => b.rank - a.rank || a.path.localeCompare(b.path));

  const lines: string[] = [];
  const selected: RankedRepoMapResult["files"] = [];
  const maxLines = options.maxLines ?? 120;
  const maxTokens = options.maxTokens ?? 4096;
  let bytes = 0;
  let truncated = false;
  for (const file of ranked) {
    const symbols = [...file.symbols].sort((a, b) => matchCount(b.name) - matchCount(a.name) ||
      Number(b.exported) - Number(a.exported) || a.line - b.line);
    const shown: IndexedAstFile["symbols"] = [];
    let included = false;
    for (const symbol of symbols.length ? symbols : [undefined]) {
      const path = file.path.replace(/[\r\n]/g, " ");
      const name = symbol?.name.replace(/[\r\n]/g, " ");
      const line = symbol ? `${path}:${symbol.line}-${symbol.endLine} ${symbol.kind} ${name}` : path;
      // UTF-8 bytes conservatively bound the budget without a model-specific tokenizer.
      const cost = Buffer.byteLength(line) + Number(lines.length > 0);
      if (lines.length + 1 > maxLines || bytes + cost > maxTokens) {
        truncated = true;
        continue;
      }
      included = true;
      lines.push(line);
      bytes += cost;
      if (symbol) shown.push(symbol);
    }
    if (included) selected.push({ ...file, symbols: shown });
  }
  return { repo: repo.repo, sha: repo.revision, files: selected, truncated, lines, rendered: lines.join("\n") };
}
