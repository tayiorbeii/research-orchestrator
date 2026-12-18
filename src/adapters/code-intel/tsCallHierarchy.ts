import { dirname, matchesGlob, posix, resolve } from "node:path";
import ts from "typescript";
import { hashSourceExcerpt, sourceLines } from "../../core/citations/verifyCitations.js";
import type { CallGraphEdge, CallGraphResult, MaterializedRepo } from "../../core/ports/CodeIndex.js";
import { indexAstSources, type IndexedAstFile } from "./astIndex.js";
import { indexModulePaths, resolveIndexedModule } from "./repoMap.js";
import { isSourcePath, readRepoSources } from "./sourceFiles.js";

interface CallEndpoint {
  path: string;
  name: string;
  line?: number;
  endLine?: number;
  contentHash?: string;
}

export interface ResolvedCallEdge extends CallGraphEdge {
  caller: CallEndpoint;
  callee: CallEndpoint;
  callSiteLines: number[];
  resolutionTier: "tier2a_ts_semantic" | "tier1_ast";
}

export interface CallHierarchyResult extends CallGraphResult {
  repo: string;
  sha: string;
  edges: ResolvedCallEdge[];
}

function scriptPath(path: string): boolean {
  return /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path);
}

const DEFAULT_OPTIONS: ts.CompilerOptions = {
  allowJs: true,
  checkJs: false,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  noEmit: true,
  types: [],
};
const normalizeCallee = (callee: string) => callee.replace(/\s+/g, "");
const siteKey = (path: string, line: number, callee: string) => JSON.stringify([path, line, normalizeCallee(callee)]);

function fileSystem(files: ReadonlyMap<string, string>) {
  const directories = new Map<string, Set<string>>();
  for (const file of files.keys()) {
    let child = posix.dirname(file);
    while (child !== "/") {
      if (!directories.has(child)) directories.set(child, new Set());
      const parent = posix.dirname(child);
      const children = directories.get(parent) ?? new Set<string>();
      children.add(child);
      directories.set(parent, children);
      child = parent;
    }
  }
  return {
    fileExists: (file: string) => files.has(file),
    readFile: (file: string) => files.get(file),
    directoryExists: (path: string) => directories.has(path) || files.has(`${path}/tsconfig.json`),
    getDirectories: (path: string) => [...(directories.get(path) ?? [])],
    useCaseSensitiveFileNames: () => true,
    readDirectory(path: string, extensions?: readonly string[], excludes?: readonly string[], includes?: readonly string[], depth?: number) {
      const prefix = path === "/" ? "/" : `${path}/`;
      return [...files.keys()].filter((file) => {
        if (!file.startsWith(prefix) || (extensions && !extensions.some((extension) => file.endsWith(extension)))) return false;
        const relative = file.slice(prefix.length);
        return (depth === undefined || relative.split("/").length <= depth) &&
          (!includes?.length || includes.some((pattern) => matchesGlob(relative, pattern) || matchesGlob(file, pattern) ||
            relative.startsWith(`${pattern}/`) || file.startsWith(`${pattern}/`))) &&
          !excludes?.some((pattern) => matchesGlob(relative, pattern) || matchesGlob(file, pattern) ||
            relative.startsWith(`${pattern}/`) || file.startsWith(`${pattern}/`));
      });
    },
  };
}

function nearestConfig(file: string, files: ReadonlyMap<string, string>, root: string): string | undefined {
  let directory = posix.dirname(file);
  while (true) {
    const config = posix.join(directory, "tsconfig.json");
    if (files.has(config)) return config;
    if (directory === root || directory === "/") return;
    directory = posix.dirname(directory);
  }
}

function edgeKey(edge: ResolvedCallEdge): string {
  const { caller, callee, resolutionTier } = edge;
  return JSON.stringify([caller.path, caller.name, caller.line, callee.path, callee.name, callee.line, resolutionTier]);
}

function fallbackEdges(files: readonly IndexedAstFile[], semanticSites: Set<string>): ResolvedCallEdge[] {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const pathsByModule = indexModulePaths(files);
  const edges: ResolvedCallEdge[] = [];
  for (const file of files) {
    for (const call of file.callSites) {
      if (semanticSites.has(siteKey(file.path, call.line, call.calleeText))) continue;
      const caller = file.symbols.find(({ name, line }) => name === call.callerName && line === call.callerLine);
      if (!caller) continue;
      const calleeText = normalizeCallee(call.calleeText);
      const parts = calleeText.split(/\?\.|\./);
      const local = parts[0];
      const imports = file.imports.flatMap((entry) =>
        entry.bindings.filter((binding) => binding.local === local).map((binding) => ({ entry, binding })));
      const imported = imports.length === 1 ? imports[0] : undefined;
      const targets = imported
        ? resolveIndexedModule(file.path, imported.entry.module, pathsByModule)
        : parts.length === 1 || local === "self" || local === "this" ? [file.path] : [];
      const name = imported?.binding.imported === "*" ? parts.at(-1) : imported?.binding.imported ?? parts.at(-1);
      const definitions = targets.flatMap((path) => byPath.get(path)?.symbols
        .filter((symbol) => symbol.name === name && ["function", "method", "class"].includes(symbol.kind))
        .map(({ name, line, endLine, contentHash }) => ({ path, name, line, endLine, contentHash })) ?? []);
      const callee = definitions.length === 1 ? definitions[0]! : {
        path: targets.length === 1 ? targets[0]! : imported?.entry.module ?? "",
        name: call.calleeText,
      };
      edges.push({
        caller: { path: file.path, name: caller.name, line: caller.line, endLine: caller.endLine, contentHash: caller.contentHash },
        callee,
        line: call.line,
        callSiteLines: [call.line],
        resolutionTier: "tier1_ast",
      });
    }
  }
  return edges;
}

interface Invocation {
  start: number;
  end: number;
  line: number;
  text: string;
}

function collectPositions(source: ts.SourceFile): { declarations: number[]; calls: Invocation[] } {
  const declarations = new Set<number>();
  const calls: Invocation[] = [];
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isClassDeclaration(node) ||
      ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) {
      if (node.name) declarations.add(node.name.getStart(source));
      else if (ts.canHaveModifiers(node)) {
        const defaultKeyword = ts.getModifiers(node)?.find((item) => item.kind === ts.SyntaxKind.DefaultKeyword);
        if (defaultKeyword) declarations.add(defaultKeyword.getStart(source));
      }
    }
    const target = ts.isCallExpression(node) || ts.isNewExpression(node) ? node.expression
      : ts.isTaggedTemplateExpression(node) ? node.tag
        : ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node) ? node.tagName : undefined;
    if (target) {
      const start = target.getStart(source);
      calls.push({
        start,
        end: target.getEnd(),
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        text: target.getText(source),
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { declarations: [...declarations], calls };
}

function collectSemanticEdges(
  sources: ReadonlyMap<string, string>,
  edges: Map<string, ResolvedCallEdge>,
  semanticSites: Set<string>,
): void {
  // Canonical virtual paths isolate module resolution and tsconfig reads to the supplied snapshot.
  const root = "/repo";
  const files = new Map([...sources].map(([path, content]) => [posix.join(root, path), content]));
  const fs = fileSystem(files);
  const groups = new Map<string | undefined, string[]>();
  for (const file of files.keys()) {
    if (!scriptPath(file)) continue;
    const config = nearestConfig(file, files, root);
    const group = groups.get(config) ?? [];
    group.push(file);
    groups.set(config, group);
  }

  for (const [config, members] of groups) {
    const currentDirectory = config ? dirname(config) : root;
    const parsed = config ? ts.readConfigFile(config, fs.readFile) : undefined;
    const configured = parsed && !parsed.error
      ? ts.parseJsonConfigFileContent(parsed.config, {
        ...fs,
        useCaseSensitiveFileNames: true,
      }, currentDirectory, undefined, config)
      : undefined;
    const settings = { ...DEFAULT_OPTIONS, ...configured?.options, allowJs: true, noEmit: true };
    if (configured?.options.module !== undefined && configured.options.moduleResolution === undefined) {
      delete settings.moduleResolution;
    } else if (configured?.options.module === undefined) {
      if (settings.moduleResolution === ts.ModuleResolutionKind.NodeNext) settings.module = ts.ModuleKind.NodeNext;
      if (settings.moduleResolution === ts.ModuleResolutionKind.Node16) settings.module = ts.ModuleKind.Node16;
    }

    const defaultLib = ts.getDefaultLibFilePath(settings);
    const libDirectory = dirname(defaultLib);
    const readFile = (file: string) =>
      fs.readFile(file) ?? (dirname(file) === libDirectory && /^lib\..*\.d\.ts$/.test(posix.basename(file)) ? ts.sys.readFile(file) : undefined);
    const scriptFiles = [...new Set([...members, ...(configured?.fileNames.filter((file) => files.has(file)) ?? [])])];
    const service = ts.createLanguageService({
      ...fs,
      fileExists: (file) => readFile(file) !== undefined,
      directoryExists: (path) => path === libDirectory || fs.directoryExists(path),
      readFile,
      getCompilationSettings: () => settings,
      getScriptFileNames: () => scriptFiles,
      getScriptVersion: () => "0",
      getScriptSnapshot: (file) => {
        const source = readFile(file);
        return source === undefined ? undefined : ts.ScriptSnapshot.fromString(source);
      },
      getCurrentDirectory: () => currentDirectory,
      getDefaultLibFileName: () => defaultLib,
    });

    try {
      const program = service.getProgram();
      if (!program) continue;
      const sitesByFile = new Map<string, ReturnType<typeof collectPositions>>();
      const memberSet = new Set(members);
      const sourceLineCache = new Map<string, string[]>();
      for (const file of members) {
        const source = program.getSourceFile(file);
        if (source) sitesByFile.set(file, collectPositions(source));
      }

      function endpoint(item: ts.CallHierarchyItem): CallEndpoint | undefined {
        const sourceFile = program?.getSourceFile(item.file);
        if (!sourceFile || !files.has(item.file) || /\.d\.[cm]?ts$/.test(item.file)) return;
        const path = posix.relative(root, item.file);
        const line = sourceFile.getLineAndCharacterOfPosition(item.span.start).line + 1;
        const endLine = sourceFile.getLineAndCharacterOfPosition(
          item.span.start + Math.max(0, item.span.length - 1),
        ).line + 1;
        let lines = sourceLineCache.get(item.file);
        if (!lines) {
          lines = sourceLines(sourceFile.text);
          sourceLineCache.set(item.file, lines);
        }
        return { path, name: item.name, line, endLine, contentHash: hashSourceExcerpt(lines.slice(line - 1, endLine).join("\n")) };
      }

      function add(callerItem: ts.CallHierarchyItem, calleeItem: ts.CallHierarchyItem, spans: ts.TextSpan[]) {
        if (!memberSet.has(callerItem.file)) return;
        const caller = endpoint(callerItem);
        const callee = endpoint(calleeItem);
        if (!caller || !callee) return;
        const sites = sitesByFile.get(callerItem.file)?.calls ?? [];
        const matched = spans.flatMap((span) => {
          const end = span.start + span.length;
          const exact = sites.find((site) => site.start === span.start && site.end === end);
          return exact ? [exact] : sites.filter((site) => site.start <= span.start && site.end >= end);
        });
        if (!matched.length) return;
        const callSiteLines = [...new Set(matched.map((site) => site.line))].sort((a, b) => a - b);
        const edge: ResolvedCallEdge = { caller, callee, callSiteLines, line: callSiteLines[0], resolutionTier: "tier2a_ts_semantic" };
        mergeEdge(edges, edge);
        for (const site of matched) semanticSites.add(siteKey(caller.path, site.line, site.text));
      }

      const visited = new Set<string>();
      for (const [file, sites] of sitesByFile) {
        for (const position of sites.declarations) {
          const prepared = service.prepareCallHierarchy(file, position);
          for (const item of Array.isArray(prepared) ? prepared : prepared ? [prepared] : []) {
            const start = item.selectionSpan.start;
            const key = JSON.stringify([item.file, start]);
            if (visited.has(key) || !memberSet.has(item.file)) continue;
            visited.add(key);
            for (const outgoing of service.provideCallHierarchyOutgoingCalls(item.file, start)) {
              add(item, outgoing.to, outgoing.fromSpans);
            }
            for (const incoming of service.provideCallHierarchyIncomingCalls(item.file, start)) {
              add(incoming.from, item, incoming.fromSpans);
            }
          }
        }

        const source = program.getSourceFile(file);
        if (source && ts.isExternalModule(source)) {
          const topLevel: ts.CallHierarchyItem = {
            name: posix.basename(file), file, kind: ts.ScriptElementKind.moduleElement,
            span: { start: 0, length: source.text.length }, selectionSpan: { start: 0, length: 0 },
          };
          for (const outgoing of service.provideCallHierarchyOutgoingCalls(file, 0)) {
            add(topLevel, outgoing.to, outgoing.fromSpans);
          }
        }
      }
    } finally {
      service.dispose();
    }
  }
}

function mergeEdge(edges: Map<string, ResolvedCallEdge>, edge: ResolvedCallEdge): void {
  const key = edgeKey(edge);
  const prior = edges.get(key);
  if (prior) {
    const callSiteLines = [...new Set([...prior.callSiteLines, ...edge.callSiteLines])].sort((a, b) => a - b);
    edges.set(key, { ...prior, callSiteLines, line: callSiteLines[0] });
  } else edges.set(key, edge);
}

export function isTsConfigOrPackageJson(path: string): boolean {
  const name = posix.basename(path).toLowerCase();
  return name === "package.json" || /^(?:ts|js)config(?:[.-].+)?\.json$/.test(name);
}

export async function tsCallHierarchy(repo: MaterializedRepo): Promise<CallHierarchyResult> {
  const sources = await readRepoSources(
    repo,
    (path) => isSourcePath(path) || isTsConfigOrPackageJson(path),
    { bestEffort: true },
  );
  const indexes = await indexAstSources(new Map([...sources].filter(([path]) => isSourcePath(path))));
  const edges = new Map<string, ResolvedCallEdge>();
  const semanticSites = new Set<string>();
  try {
    collectSemanticEdges(sources, edges, semanticSites);
  } catch {
    // Preserve Tier 1 AST fallback edges if semantic analysis fails.
  }
  for (const edge of fallbackEdges(indexes, semanticSites)) mergeEdge(edges, edge);
  return {
    repo: repo.repo,
    sha: repo.revision,
    edges: [...edges.values()].sort((a, b) => a.caller.path.localeCompare(b.caller.path) ||
      (a.line ?? 0) - (b.line ?? 0) || a.callee.path.localeCompare(b.callee.path) || a.callee.name.localeCompare(b.callee.name)),
  };
}
