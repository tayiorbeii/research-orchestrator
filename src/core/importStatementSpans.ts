import ts from "typescript";

type LineSpan = { start: number; end: number };

const BINDING_TOKEN = /^[\w$]+$|^[{},*]$/;

/** Zero-based spans shared by the quotation assessor and excerpt cropper. */
export function importStatementSpans(lines: readonly string[]): Array<LineSpan | undefined> {
  const ranges: LineSpan[] = [];
  const record = (start: number, end: number) => {
    const previous = ranges.at(-1);
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else ranges.push({ start, end });
  };
  let pending: { start: number; kind: "import" | "export" | "use"; previous: string } | undefined;
  const finish = (end?: number) => {
    // A bare import line can be a Python import or a truncated source excerpt.
    if (pending && (end !== undefined || pending.kind === "import")) {
      record(pending.start, end ?? pending.start);
    }
    pending = undefined;
  };

  for (const { line, tokens } of codeLines(lines)) {
    const first = tokens[0];
    const otherImport = otherImportKind(tokens);
    if (first === "import" || first === "export" || otherImport) finish();

    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (!pending) {
        if (token === "import" && tokens[index + 1] !== "(" && tokens[index + 1] !== ".") {
          pending = { start: line, kind: "import", previous: token };
        } else if (token === "export") {
          pending = { start: line, kind: "export", previous: token };
        } else if (index === 0 && otherImport === "use") {
          pending = { start: line, kind: "use", previous: token };
        } else {
          if (index === 0 && otherImport === "single") record(line, line);
          break;
        }
        continue;
      }
      if (token === ";") {
        finish(pending.kind === "export" ? undefined : line);
      } else if (pending.kind !== "use") {
        if (token === '"' && (pending.previous === "from" || pending.previous === "import")) {
          finish(line);
          if (tokens[index + 1] !== ";") break;
          index += 1;
          continue;
        }
        if (pending.previous === "export" && token === "type") {
          pending.previous = "export type";
          continue;
        }
        if (!BINDING_TOKEN.test(token) || (pending.kind === "export" &&
            (pending.previous === "export" || pending.previous === "export type") && token !== "{" && token !== "*")) {
          if (pending.previous === "import" && (token === "(" || token === ".")) pending = undefined;
          else finish();
          break;
        }
        pending.previous = token;
      }
    }
  }
  finish();
  const spans: Array<LineSpan | undefined> = Array(lines.length);
  for (const span of ranges) spans.fill(span, span.start, span.end + 1);
  return spans;
}

function otherImportKind(tokens: string[]): "use" | "single" | undefined {
  const first = tokens[0];
  if (first === "#include" || (first === "from" && tokens.indexOf("import", 2) !== -1)) return "single";
  if (first === "const" || first === "let" || first === "var") {
    const equals = tokens.indexOf("=");
    if (equals > 1 && tokens[equals + 1] === "require" && tokens[equals + 2] === "(") return "single";
  }
  let use = 0;
  if (first === "pub") use = tokens[1] === "(" ? tokens.indexOf(")", 2) + 1 : 1;
  if (tokens[use] !== "use" || !/^(?:\w+|::|\{)$/.test(tokens[use + 1] ?? "")) return undefined;
  if (tokens.includes("{", use + 1)) return "use";
  if (tokens.includes(";", use + 1)) return "single";
  return undefined;
}

function* codeLines(lines: readonly string[]): Generator<{ line: number; tokens: string[] }> {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, lines.join("\n"));
  const kind = ts.SyntaxKind;
  let line = 0;
  let nextLine = (lines[0]?.length ?? 0) + 1;
  let tokens: string[] = [];
  for (let token = scanner.scan(); token !== kind.EndOfFileToken; token = scanner.scan()) {
    const start = scanner.getTokenStart();
    if (start >= nextLine) {
      if (tokens.length) yield { line, tokens };
      tokens = [];
      while (line + 1 < lines.length && start >= nextLine) nextLine += lines[++line]!.length + 1;
    }
    if (token === kind.TemplateHead) skipTemplate(scanner);
    if (token === kind.StringLiteral) tokens.push('"');
    else if (token === kind.TemplateHead || token === kind.NoSubstitutionTemplateLiteral) tokens.push("`");
    else tokens.push(scanner.getTokenText());
  }
  if (tokens.length) yield { line, tokens };
}

/** Consume template interpolations as part of the literal, including nested templates. */
function skipTemplate(scanner: ts.Scanner): void {
  const kind = ts.SyntaxKind;
  const braces = [0];
  while (braces.length > 0) {
    const token = scanner.scan();
    if (token === kind.EndOfFileToken) return;
    if (token === kind.TemplateHead) braces.push(0);
    if (token === kind.OpenBraceToken) braces[braces.length - 1]! += 1;
    if (token === kind.CloseBraceToken) {
      if (braces.at(-1) !== 0) braces[braces.length - 1]! -= 1;
      else if (scanner.reScanTemplateToken(false) === kind.TemplateTail) braces.pop();
    }
  }
}
