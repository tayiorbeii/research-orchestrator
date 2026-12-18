import { readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

function isWithin(directory: string, path: string): boolean {
  const fromDirectory = relative(directory, path);
  return fromDirectory !== ".." && !fromDirectory.startsWith(`..${sep}`) && !isAbsolute(fromDirectory);
}

function importTarget(node: ts.Node): ts.Node | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node) && (
    node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === "require")
  )) return node.arguments[0];
}

export function checkBoundaries(rootDir = repoRoot): string[] {
  const root = resolve(rootDir);
  const src = resolve(root, "src");
  const core = resolve(src, "core");
  const capability = resolve(src, "capability");
  const adapters = resolve(src, "adapters");
  const surfaces = resolve(src, "surfaces");
  const mcp = resolve(src, "mcp");
  const cliBase = resolve(src, "cli");
  const diagnostics: string[] = [];

  for (const file of ts.sys.readDirectory(src, [".ts", ".tsx", ".mts", ".cts"]).sort()) {
    const inCore = isWithin(core, file);
    const inCapability = isWithin(capability, file);
    if (!inCore && !inCapability) continue;
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);

    function report(target: ts.Node, reason: string) {
      const { line } = source.getLineAndCharacterOfPosition(target.getStart(source));
      diagnostics.push(`${relative(root, file).split(sep).join("/")}:${line + 1}: ${reason}`);
    }

    function visit(node: ts.Node) {
      const target = importTarget(node);
      if (target && !ts.isStringLiteralLike(target)) {
        report(target, "module specifier must be a string literal to verify the import boundary");
      } else if (target) {
        const specifier = target.text;
        const resolved = resolve(specifier.startsWith(".") ? dirname(file) : root, specifier);
        const resolvedWithoutExt = resolved.replace(/\.[cm]?[jt]sx?$/, "");
        if (inCore && (
          isWithin(adapters, resolved) || isWithin(surfaces, resolved) ||
          isWithin(mcp, resolved) || resolvedWithoutExt === cliBase ||
          /^(?:node:)?(?:sqlite|child_process)$/.test(specifier)
        )) report(target, `core cannot import "${specifier}"`);
        if (inCapability && !(
          /^(?:effect(?:\/|$)|@effect\/[^/])/.test(specifier) ||
          (specifier.startsWith("./") && isWithin(capability, resolved))
        )) report(target, `capability cannot import "${specifier}"`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return diagnostics;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const diagnostics = checkBoundaries();
  if (diagnostics.length > 0) {
    console.error(diagnostics.join("\n"));
    process.exitCode = 1;
  }
}
