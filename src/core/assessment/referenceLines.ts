import ts from "typescript";
import type { SourceObservation } from "../../schemas/researchContracts.js";

type LineSpan = { start: number; end: number };
type ReferenceSpans = ReadonlyArray<LineSpan | undefined>;

// Keep main's line-based classification across languages. These checks do not
// depend on whether preceding text tokenizes as JavaScript.
const IMPORT_LINE = /^\s*(?:import\b|export\s+(?:\*|\{[^}]*\})\s+from\b|from\s+[\w.]+\s+import\b|(?:pub(?:\([^)]*\))?\s+)?use\s+[\w:{}, *]+;|#include\b|(?:const|let|var)\s+[^=]+=\s*require\()/;
const JS_OPEN = /^\s*(?:import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?|export\s+(?:type\s+)?)\{[^}]*$/;
const RUST_OPEN = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+[\w:]*\{[^}]*$/;

/** Zero-based, inclusive spans of import/reference lines in the source. */
export function referenceLineSpans(lines: readonly string[], path: string): ReferenceSpans {
  const spans = lines.map((line, index) => IMPORT_LINE.test(line) ? { start: index, end: index } : undefined);
  const templateText = templateTextLines(lines, path);
  let open: { start: number; language: "js" | "rust" } | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!open) {
      if (templateText?.[index]) {
        spans[index] = undefined;
      } else if (JS_OPEN.test(line)) {
        open = { start: index, language: "js" };
      } else if (RUST_OPEN.test(line)) {
        open = { start: index, language: "rust" };
      } else if (/^\s*import(?:\s+type)?\s*$/.test(line) && /^\s*\{[^}]*$/.test(lines[index + 1] ?? "")) {
        // The import keyword and opening brace may be on separate lines.
        open = { start: index, language: "js" };
      } else if (/^\s*export\s+\*\s+as\s+[\w$]+\s+from\b/.test(line)) {
        spans[index] = { start: index, end: index };
      }
      continue;
    }
    if (open.language === "js" && /^\s*\}\s*$/.test(line) && /^\s*from\b/.test(lines[index + 1] ?? "")) {
      index += 1;
    } else if (open.language === "js" ? !/\}\s*from\b/.test(line) : !/\}\s*;/.test(line)) {
      continue;
    }
    spans.fill({ start: open.start, end: index }, open.start, index + 1);
    open = undefined;
  }
  if (open) spans.fill({ start: open.start, end: lines.length - 1 }, open.start);
  return spans;
}

/** Ignore import lookalikes in multiline JavaScript template text. */
function templateTextLines(lines: readonly string[], path: string): Uint8Array | undefined {
  if (!/\.[cm]?[jt]sx?$/i.test(path) || !lines.some((line) => line.includes("`"))) return;
  const source = ts.createSourceFile(path, lines.join("\n"), ts.ScriptTarget.Latest);
  const textLines = new Uint8Array(lines.length);
  const pending: ts.Node[] = [source];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
      const end = source.getLineAndCharacterOfPosition(node.end).line;
      textLines.fill(1, start + 1, end);
    }
    ts.forEachChild(node, (child) => { pending.push(child); });
  }
  return textLines;
}

// Each window shares the full source classification. The offset maps its
// excerpt back to that classification without adding persisted fields.
const sourceReferences = new WeakMap<SourceObservation, { spans: ReferenceSpans; offset: number }>();

export function rememberReferenceLines(observation: SourceObservation, spans: ReferenceSpans, firstLine: number): void {
  sourceReferences.set(observation, { spans, offset: (observation.startLine ?? firstLine) - firstLine });
}

export function referenceLinesForObservation(observation: SourceObservation, lines: readonly string[]) {
  return sourceReferences.get(observation) ?? { spans: referenceLineSpans(lines, observation.path ?? ""), offset: 0 };
}
