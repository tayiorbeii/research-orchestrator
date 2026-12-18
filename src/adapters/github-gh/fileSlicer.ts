import { isUtf8 } from "node:buffer";
import { sourceLines } from "../../core/citations/verifyCitations.js";
import type { FileEvidence, FileReadRequest, FoundFileEvidence } from "../../core/ports/EvidenceProvider.js";

type FileView = Omit<FoundFileEvidence, "provider" | "repo" | "path" | "ref" | "resolvedRevision" | "url">;
type LineRange = { startLine: number; endLine: number };
const LFS_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid (sha256:[a-f0-9]{64})\r?\nsize (0|[1-9][0-9]*)(?:\r?\n)?(?![\s\S])/;

export function isBinaryFile(bytes: Buffer): boolean {
  if (bytes.includes(0) || !isUtf8(bytes)) return true;
  let controls = 0;
  const threshold = bytes.length * 0.02;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]!;
    if ((byte < 32 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13 || byte === 127) && ++controls > threshold) {
      return true;
    }
  }
  return false;
}

export function parseLfsPointer(text: string): FileEvidence["lfsPointer"] {
  if (text.length > 256) return undefined;
  const match = LFS_POINTER.exec(text);
  const size = Number(match?.[2]);
  return match?.[1] && Number.isSafeInteger(size) ? { oid: match[1], size } : undefined;
}

export function sliceFile(bytes: Buffer, input: FileReadRequest): FileView {
  const byteLength = bytes.length;
  if (isBinaryFile(bytes)) {
    return { byteLength, isBinary: true, readStatus: "unavailable", unavailableReason: "The file contains binary data." };
  }
  const text = bytes.toString("utf8");
  const lfsPointer = parseLfsPointer(text);
  if (lfsPointer) {
    return {
      byteLength, lfsPointer, readStatus: "unavailable",
      unavailableReason: "The file is a Git LFS pointer. Its referenced content is unavailable.",
    };
  }

  if (input.view === "symbols") {
    return {
      byteLength, readStatus: "partial", symbols: outline(text, input.path),
      truncationNotice: "The symbol outline contains declarations and their source line numbers.",
    };
  }

  const hasSelection = input.ranges !== undefined || input.matchString !== undefined
    || input.startLine !== undefined || input.endLine !== undefined;
  if (!hasSelection) return renderView(text, byteLength, input.maxBytes);

  const lines = sourceLines(text);
  let windows: LineRange[];
  if (lines.length === 0) {
    windows = [];
  } else if (input.ranges !== undefined) {
    windows = mergeRanges(input.ranges.map(({ startLine, endLine }) => ({
      startLine: integer(startLine, 1, 1),
      endLine: Math.min(lines.length, integer(endLine, lines.length, 1)),
    })));
  } else if (input.matchString !== undefined) {
    windows = matchRanges(lines, input.matchString.replaceAll("\r\n", "\n"), integer(input.matchContextLines, 3, 0));
  } else {
    windows = mergeRanges([{
      startLine: integer(input.startLine, 1, 1),
      endLine: Math.min(lines.length, integer(input.endLine, lines.length, 1)),
    }]);
  }

  if (windows.length === 0) {
    return { byteLength, readStatus: "unavailable", unavailableReason: "No source lines matched the requested file view." };
  }
  const single = windows.length === 1 ? windows[0] : undefined;
  const extract = ({ startLine, endLine }: LineRange) => lines.slice(startLine - 1, endLine).join("\n");
  const content = single ? extract(single) : windows.map(
    (range) => `@@ lines ${range.startLine}-${range.endLine} @@\n${extract(range)}`,
  ).join("\n");
  const notice = single?.startLine === 1 && single.endLine === lines.length
    ? undefined : "The file view contains selected source lines.";
  return renderView(content, byteLength, input.maxBytes, notice, single?.startLine);
}

function integer(value: number | undefined, fallback: number, minimum: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(minimum, Math.trunc(value)) : fallback;
}

function mergeRanges(ranges: LineRange[]): LineRange[] {
  const merged: LineRange[] = [];
  ranges.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  for (const range of ranges) appendWindow(merged, range);
  return merged;
}

function appendWindow(windows: LineRange[], range: LineRange): void {
  if (range.startLine > range.endLine) return;
  const last = windows.at(-1);
  if (last && range.startLine <= last.endLine + 1) last.endLine = Math.max(last.endLine, range.endLine);
  else windows.push(range);
}

function matchRanges(lines: string[], needle: string, context: number): LineRange[] {
  if (!needle) return [];
  const terms = needle.split("\n");
  const ranges: LineRange[] = [];
  const first = terms[0]!;
  const middle = terms.slice(1, -1);
  const last = terms.at(-1)!;
  for (let i = 0; i <= lines.length - terms.length; i += 1) {
    const matches = terms.length === 1 ? lines[i]!.includes(first)
      : lines[i]!.endsWith(first) && middle.every((term, j) => lines[i + j + 1] === term)
        && lines[i + terms.length - 1]!.startsWith(last);
    if (matches) appendWindow(ranges, {
      startLine: Math.max(1, i + 1 - context), endLine: Math.min(lines.length, i + terms.length + context),
    });
  }
  return ranges;
}

function renderView(
  text: string, byteLength: number, maxBytes?: number, notice?: string, startLine?: number,
): FileView {
  // A disjoint view labels each excerpt and has no single source offset.
  const firstLine = startLine ?? (notice ? undefined : 1);
  const limit = integer(maxBytes, Infinity, 0);
  let content = text;
  if (Buffer.byteLength(text) > limit) {
    const bytes = Buffer.from(text);
    let end = limit;
    while ((bytes[end]! & 0xc0) === 0x80) end -= 1;
    content = bytes.toString("utf8", 0, end);
    notice = "The file view was limited by the requested byte budget.";
  }
  const lineCount = sourceLines(content).length;
  return {
    byteLength, content, readStatus: notice ? "partial" : "complete", truncationNotice: notice,
    ...(firstLine !== undefined && lineCount > 0 ? {
      startLine: firstLine, endLine: firstLine + lineCount - 1, offsetStart: firstLine - 1, offsetSemantics: "line",
    } : {}),
  };
}

function outline(text: string, path: string): NonNullable<FileEvidence["symbols"]> {
  const python = /\.pyi?$/i.test(path);
  if (!python && !/\.[cm]?[jt]sx?$/i.test(path)) return [];
  const declaration = python
    ? /^\s*(?:async\s+)?(def|class)\s+([\p{ID_Start}_][\p{ID_Continue}]*)/u
    : /^\s*(?:(?:export|default|declare|abstract|async)\s+)*(function|class|interface|type)\s*\*?\s+([\p{ID_Start}_$][\p{ID_Continue}$]*)/u;
  const exportedConst = /^\s*export\s+(?:declare\s+)?(const)\s+([\p{ID_Start}_$][\p{ID_Continue}$]*)/u;
  const symbols: NonNullable<FileEvidence["symbols"]> = [];
  for (const [index, line] of sourceLines(text).entries()) {
    const match = declaration.exec(line) ?? (python ? null : exportedConst.exec(line));
    if (match?.[1] && match[2]) symbols.push({ kind: match[1] === "def" ? "function" : match[1], name: match[2], line: index + 1 });
  }
  return symbols;
}
