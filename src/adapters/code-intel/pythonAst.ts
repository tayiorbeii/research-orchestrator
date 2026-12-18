import { runCodeIntelProcess } from "./materializer.js";
import type { AstCallSite, AstImport, AstSymbol } from "./astIndex.js";

type PythonSymbol = Omit<AstSymbol, "contentHash">;
export interface PythonIndex {
  symbols: PythonSymbol[];
  imports: AstImport[];
  callSites: AstCallSite[];
  identifiers: string[];
}

// The pinned ast-grep Node binding has no built-in Python grammar.
const PARSE_PYTHON = String.raw`
import ast
import json
import sys

source = sys.stdin.buffer.read().decode("utf-8-sig")

class Index(ast.NodeVisitor):
    def __init__(self):
        self.symbols = []
        self.imports = []
        self.callSites = []
        self.identifiers = set()
        self.caller = None
        self.inside_class = False
        self.depth = 0

    def declaration(self, node, kind):
        line = min([node.lineno] + [d.lineno for d in node.decorator_list])
        self.symbols.append(dict(name=node.name, kind=kind, line=line,
            endLine=node.end_lineno, exported=self.depth == 0 and not node.name.startswith("_")))
        previous = self.caller, self.inside_class
        self.caller = (node.name, line) if kind != "class" else None
        self.inside_class = kind == "class"
        self.depth += 1
        for child in node.body:
            self.visit(child)
        self.depth -= 1
        self.caller, self.inside_class = previous

    def visit_ClassDef(self, node):
        self.declaration(node, "class")

    def visit_FunctionDef(self, node):
        self.declaration(node, "method" if self.inside_class else "function")

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_Lambda(self, node):
        # Calls inside a lambda belong to that anonymous function.
        return

    def visit_Import(self, node):
        for item in node.names:
            self.imports.append(dict(module=item.name, identifiers=[item.asname or item.name.split(".")[0]],
                bindings=[dict(imported="*", local=item.asname or item.name.split(".")[0])]))

    def visit_ImportFrom(self, node):
        self.imports.append(dict(module="." * node.level + (node.module or ""),
            identifiers=[item.name for item in node.names],
            bindings=[dict(imported=item.name, local=item.asname or item.name) for item in node.names]))

    def visit_Name(self, node):
        if isinstance(node.ctx, ast.Load):
            self.identifiers.add(node.id)

    def visit_Attribute(self, node):
        if isinstance(node.ctx, ast.Load):
            self.identifiers.add(node.attr)
        self.generic_visit(node)

    def visit_Call(self, node):
        if self.caller:
            name, line = self.caller
            self.callSites.append(dict(callerName=name, callerLine=line,
                calleeText=ast.unparse(node.func), line=node.lineno))
        self.generic_visit(node)

index = Index()
try:
    index.visit(ast.parse(source))
except SyntaxError:
    pass
index.identifiers = sorted(index.identifiers)
print(json.dumps(vars(index)))
`;

export async function parsePython(source: string): Promise<PythonIndex> {
  const output = await runCodeIntelProcess("python3", ["-I", "-S", "-c", PARSE_PYTHON], "/", {
    input: Buffer.from(source),
  });
  return JSON.parse(output.toString("utf8")) as PythonIndex;
}
