import { extname } from "node:path";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { hashSourceExcerpt, sourceLines } from "../../core/citations/verifyCitations.js";
import type { AstFileIndex, AstSymbolInfo, MaterializedRepo } from "../../core/ports/CodeIndex.js";
import { parsePython } from "./pythonAst.js";
import { readRepoFile } from "./sourceFiles.js";

export interface AstSymbol extends AstSymbolInfo {
  endLine: number;
  exported: boolean;
  contentHash: string;
}

export interface AstImport {
  module: string;
  identifiers: string[];
  bindings: Array<{ imported: string; local: string }>;
}

export interface AstCallSite {
  callerName: string;
  callerLine: number;
  calleeText: string;
  line: number;
}

export interface IndexedAstFile extends AstFileIndex {
  symbols: AstSymbol[];
  imports: AstImport[];
  callSites: AstCallSite[];
  identifiers: string[];
}

const DECLARATION_KINDS = new Map([
  ["function_declaration", "function"],
  ["generator_function_declaration", "function"],
  ["method_definition", "method"],
  ["class_declaration", "class"],
  ["abstract_class_declaration", "class"],
  ["interface_declaration", "interface"],
  ["type_alias_declaration", "type"],
]);
const FUNCTION_KINDS = new Set([
  "function_declaration", "generator_function_declaration", "method_definition",
  "arrow_function", "function_expression", "generator_function",
]);
const IDENTIFIER_KINDS = new Set(["identifier", "type_identifier", "property_identifier", "shorthand_property_identifier"]);

function jsLanguage(path: string): Lang | undefined {
  switch (extname(path).toLowerCase()) {
    case ".ts": case ".mts": case ".cts": return Lang.TypeScript;
    case ".tsx": case ".jsx": return Lang.Tsx;
    case ".js": case ".mjs": case ".cjs": return Lang.JavaScript;
  }
}

function jsImport(node: SgNode): AstImport | undefined {
  const module = node.field("source")?.text().slice(1, -1);
  if (!module) return;
  const bindings: AstImport["bindings"] = [];
  for (const clause of node.namedChildren()) {
    if (clause.is("import_clause")) {
      for (const item of clause.namedChildren()) {
        if (item.is("identifier")) bindings.push({ imported: "default", local: item.text() });
        else if (item.is("namespace_import")) {
          const name = item.namedChildren()[0]?.text();
          if (name) bindings.push({ imported: "*", local: name });
        }
      }
    }
    if (clause.is("namespace_export")) {
      const name = clause.namedChildren()[0]?.text();
      if (name) bindings.push({ imported: "*", local: name });
    }
  }
  for (const specifier of node.findAll({ rule: { any: [{ kind: "import_specifier" }, { kind: "export_specifier" }] } })) {
    const name = specifier.field("name")?.text();
    if (name) bindings.push({ imported: name, local: specifier.field("alias")?.text() ?? name });
  }
  return { module, identifiers: bindings.map(({ imported }) => imported), bindings };
}

export async function indexAstSource(path: string, source: string): Promise<IndexedAstFile> {
  const lines = sourceLines(source);
  const excerptHash = (line: number, endLine: number) => hashSourceExcerpt(lines.slice(line - 1, endLine).join("\n"));
  if (extname(path).toLowerCase() === ".py") {
    const parsed = await parsePython(source);
    return {
      path,
      symbols: parsed.symbols.map((symbol) => ({ ...symbol, contentHash: excerptHash(symbol.line, symbol.endLine) })),
      imports: parsed.imports,
      identifiers: parsed.identifiers,
      callSites: parsed.callSites,
    };
  }

  const result: IndexedAstFile = { path, symbols: [], imports: [], callSites: [], identifiers: [] };
  const language = jsLanguage(path);
  if (!language) return result;
  const identifiers = new Set<string>();
  const localExports = new Set<string>();

  function visit(node: SgNode, caller?: AstSymbol) {
    const kind = String(node.kind());
    const parent = node.parent();
    let symbolKind = DECLARATION_KINDS.get(kind);
    let named = node.field("name");
    let span = node;

    if (kind === "variable_declarator" && named?.is("identifier")) {
      symbolKind = parent?.children().find((child) => ["const", "let", "var"].includes(String(child.kind())))?.text() ?? "variable";
    } else if (FUNCTION_KINDS.has(kind) && !symbolKind) {
      if (parent?.is("variable_declarator")) {
        named = parent.field("name");
        symbolKind = "function";
        span = parent;
      } else if (parent?.is("pair") || parent?.is("public_field_definition")) {
        named = parent.field("key") ?? parent.field("name");
        symbolKind = "method";
        span = parent;
      }
    } else if (kind === "class" && parent?.is("variable_declarator")) {
      named = parent.field("name");
      symbolKind = "class";
      span = parent;
    }
    if (!named && parent?.is("export_statement")) named = parent.children().find((child) => child.kind() === "default") ?? null;
    const statement = span.is("variable_declarator") ? span.parent() : null;
    const singleDeclaration = statement?.namedChildren().length === 1;
    const exportWrapper = (statement ?? span).parent();
    const exported = symbolKind !== "method" && exportWrapper?.is("export_statement") === true;
    if (singleDeclaration) span = statement!;
    if (exported && (!statement || singleDeclaration)) span = exportWrapper!;
    if (FUNCTION_KINDS.has(kind)) caller = undefined;
    if (symbolKind && named && !(kind === "variable_declarator" &&
      ["arrow_function", "function_expression", "generator_function", "class"].includes(String(node.field("value")?.kind())))) {
      const { start, end } = span.range();
      const line = start.line + 1;
      const endLine = end.line + Number(end.column > 0);
      const symbol = { name: named.text(), kind: symbolKind, line, endLine, exported, contentHash: excerptHash(line, endLine) };
      result.symbols.push(symbol);
      if (FUNCTION_KINDS.has(kind)) caller = symbol;
    }

    if (kind === "import_statement" || kind === "export_statement") {
      const entry = jsImport(node);
      if (entry) result.imports.push(entry);
      else if (kind === "export_statement") {
        for (const specifier of node.findAll({ rule: { kind: "export_specifier" } })) {
          const name = specifier.field("name")?.text();
          if (name) localExports.add(name);
        }
      }
    }
    if (IDENTIFIER_KINDS.has(kind) && parent?.field("name")?.id() !== node.id()) {
      identifiers.add(node.text());
    }

    if (caller && (kind === "call_expression" || kind === "new_expression")) {
      const callee = node.field("function") ?? node.field("constructor");
      if (callee) result.callSites.push({
        callerName: caller.name,
        callerLine: caller.line,
        calleeText: callee.text(),
        line: node.range().start.line + 1,
      });
    }
    for (const child of node.namedChildren()) visit(child, caller);
  }

  visit(parse(language, source.replace(/\r\n?/g, "\n")).root());
  for (const symbol of result.symbols) {
    if (localExports.has(symbol.name)) symbol.exported = true;
  }
  result.identifiers = [...identifiers];
  return result;
}

export async function indexAstFile(repo: MaterializedRepo, path: string): Promise<IndexedAstFile> {
  return indexAstSource(path, await readRepoFile(repo, path));
}

export async function indexAstSources(sources: ReadonlyMap<string, string>): Promise<IndexedAstFile[]> {
  const files: IndexedAstFile[] = [];
  const paths = [...sources.keys()];
  for (let offset = 0; offset < paths.length; offset += 16) {
    files.push(
      ...(await Promise.all(
        paths.slice(offset, offset + 16).map((path) =>
          indexAstSource(path, sources.get(path)!).catch(
            (): IndexedAstFile => ({ path, symbols: [], imports: [], callSites: [], identifiers: [] }),
          ),
        ),
      )),
    );
  }
  return files;
}
