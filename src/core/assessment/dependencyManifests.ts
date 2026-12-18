export type DependencyManifestFormat =
  | "package_json"
  | "requirements_txt"
  | "pyproject_toml"
  | "setup_cfg"
  | "setup_py"
  | "pipfile"
  | "r_description";

export type DependencyEcosystem = "node" | "python" | "r";

export interface ParsedDependencyEntry {
  name: string;
  constraint: string;
  section: string;
}

export interface ParsedDependencyManifest {
  format: DependencyManifestFormat;
  parseable: boolean;
  entries: ParsedDependencyEntry[];
  limitations: string[];
  incompleteCoverage: boolean;
}

const PACKAGE_JSON_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

const NODE_HINT_TOKENS = new Set([
  "js", "ts", "javascript", "typescript", "node", "nodejs", "node.js",
  "npm", "pnpm", "yarn", "bun", "next", "nextjs", "next.js", "react", "jsx", "tsx",
]);

const PYTHON_HINT_TOKENS = new Set([
  "python", "python3", "py", "pip", "poetry", "pipenv", "uv", "pypi", "setuptools",
]);

const R_HINT_TOKENS = new Set([
  "r", "cran", "rlang", "rstats", "tidyverse", "rmarkdown",
]);

const FORMAT_PRIORITY: Readonly<Record<DependencyManifestFormat, number>> = {
  pyproject_toml: 0,
  requirements_txt: 1,
  setup_cfg: 2,
  setup_py: 3,
  pipfile: 4,
  package_json: 5,
  r_description: 6,
};

const SPEC_TABLE_KEYS = new Set([
  "version", "git", "url", "path", "file", "extras", "optional", "python",
  "markers", "source", "allow-prereleases", "develop", "rev", "tag", "branch",
  "subdirectory", "platform", "editable", "ref", "index",
]);

const R_DEPENDENCY_FIELDS: Readonly<Record<string, string>> = {
  depends: "Depends",
  imports: "Imports",
  suggests: "Suggests",
  enhances: "Enhances",
  linkingto: "LinkingTo",
};

function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, "/");
}

function addUnique<T>(target: T[], value: T): void {
  if (!target.includes(value)) target.push(value);
}

/** Identify a recognized dependency manifest format from a repository-relative path. */
export function detectManifestFormat(path: string): DependencyManifestFormat | undefined {
  const normalized = normalizeSlashes(path);
  if (/(^|\/)package\.json$/i.test(normalized)) return "package_json";
  if (/(^|\/)(?:[^/]*requirements[^/]*\.txt|requirements\/[^/]+\.txt)$/i.test(normalized)) return "requirements_txt";
  if (/(^|\/)pyproject\.toml$/i.test(normalized)) return "pyproject_toml";
  if (/(^|\/)setup\.cfg$/i.test(normalized)) return "setup_cfg";
  if (/(^|\/)setup\.py$/i.test(normalized)) return "setup_py";
  if (/(^|\/)pipfile$/i.test(normalized)) return "pipfile";
  if (/(^|\/)DESCRIPTION$/.test(normalized)) return "r_description";
  return undefined;
}

/** True when the repository path names a supported dependency manifest file. */
export function isDependencyManifestPath(path: string): boolean {
  return detectManifestFormat(path) !== undefined;
}

/** Return the ecosystem associated with a manifest format. */
export function manifestEcosystem(format: DependencyManifestFormat): DependencyEcosystem {
  if (format === "package_json") return "node";
  if (format === "r_description") return "r";
  return "python";
}

/** Infer ecosystems from language or ecosystem hint strings without substring false positives. */
export function inferEcosystemsFromHints(
  hints: readonly (string | null | undefined)[] | undefined,
): DependencyEcosystem[] {
  const ecosystems: DependencyEcosystem[] = [];
  for (const hint of hints ?? []) {
    if (!hint) continue;
    for (const rawToken of hint.split(/[\s,;/|+()]+/)) {
      const token = rawToken.trim().toLowerCase();
      if (!token) continue;
      if (NODE_HINT_TOKENS.has(token)) addUnique(ecosystems, "node");
      if (PYTHON_HINT_TOKENS.has(token)) addUnique(ecosystems, "python");
      if (R_HINT_TOKENS.has(token)) addUnique(ecosystems, "r");
    }
  }
  return ecosystems;
}

/** Infer ecosystems from recognized manifest paths or source file extensions. */
export function inferEcosystemsFromPaths(paths: readonly string[]): DependencyEcosystem[] {
  const ecosystems: DependencyEcosystem[] = [];
  for (const rawPath of paths) {
    const normalized = normalizeSlashes(rawPath);
    const format = detectManifestFormat(normalized);
    if (format) {
      addUnique(ecosystems, manifestEcosystem(format));
      continue;
    }
    if (/\.[cm]?[jt]sx?$/i.test(normalized)) addUnique(ecosystems, "node");
    else if (/\.pyi?$|\.ipynb$/i.test(normalized)) addUnique(ecosystems, "python");
    else if (/\.[rR]$|\.[rR]md$/.test(normalized)) addUnique(ecosystems, "r");
  }
  return ecosystems;
}

/** Return canonical default manifest filenames for an ecosystem when tree listing is unavailable. */
export function defaultManifestsForEcosystem(ecosystem: DependencyEcosystem): string[] {
  if (ecosystem === "node") return ["package.json"];
  if (ecosystem === "python") return ["pyproject.toml", "requirements.txt", "setup.cfg", "setup.py", "Pipfile"];
  return ["DESCRIPTION"];
}

/**
 * Select and rank dependency manifests from a repository tree, preferring
 * matching ecosystems, shallowest directory depth, and canonical format order.
 */
export function selectManifestPathsFromTree(
  treePaths: readonly string[],
  ecosystems: readonly DependencyEcosystem[] = [],
  maxPaths = 3,
  excludePaths?: ReadonlySet<string>,
  options?: { diversifyFromExcluded?: boolean },
): string[] {
  if (maxPaths <= 0) return [];
  const uniquePaths = [...new Set(treePaths)];
  const recognized: Array<{ path: string; format: DependencyManifestFormat; ecosystem: DependencyEcosystem }> = [];
  for (const path of uniquePaths) {
    if (excludePaths?.has(path)) continue;
    const format = detectManifestFormat(path);
    if (!format) continue;
    recognized.push({ path, format, ecosystem: manifestEcosystem(format) });
  }
  if (recognized.length === 0) return [];

  const ecoRank = (eco: DependencyEcosystem): number => {
    if (ecosystems.length === 0) return 0;
    const index = ecosystems.indexOf(eco);
    return index === -1 ? ecosystems.length : index;
  };

  const depth = (path: string) => normalizeSlashes(path).replace(/^\.\//, "").split("/").length - 1;
  const isCanonicalRequirements = (path: string) =>
    normalizeSlashes(path).split("/").at(-1)?.toLowerCase() === "requirements.txt";

  recognized.sort((left, right) => {
    const ecoDiff = ecoRank(left.ecosystem) - ecoRank(right.ecosystem);
    if (ecoDiff !== 0) return ecoDiff;
    const depthDiff = depth(left.path) - depth(right.path);
    if (depthDiff !== 0) return depthDiff;
    const formatDiff = FORMAT_PRIORITY[left.format] - FORMAT_PRIORITY[right.format];
    if (formatDiff !== 0) return formatDiff;
    if (left.format === "requirements_txt" && right.format === "requirements_txt") {
      const canonicalDiff = Number(isCanonicalRequirements(right.path)) - Number(isCanonicalRequirements(left.path));
      if (canonicalDiff !== 0) return canonicalDiff;
    }
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  });

  if (options?.diversifyFromExcluded && excludePaths && excludePaths.size > 0) {
    const excludedEcosystems = new Set<DependencyEcosystem>();
    for (const excludedPath of excludePaths) {
      const fmt = detectManifestFormat(excludedPath);
      if (fmt) excludedEcosystems.add(manifestEcosystem(fmt));
    }
    if (excludedEcosystems.size > 0) {
      const selected: string[] = [];
      const seenEcos = new Set<DependencyEcosystem>();
      for (const item of recognized) {
        if (selected.length >= maxPaths) break;
        if (!excludedEcosystems.has(item.ecosystem) && !seenEcos.has(item.ecosystem)) {
          seenEcos.add(item.ecosystem);
          selected.push(item.path);
        }
      }
      for (const item of recognized) {
        if (selected.length >= maxPaths) break;
        if (!selected.includes(item.path)) {
          selected.push(item.path);
        }
      }
      return selected;
    }
  }

  return recognized.slice(0, maxPaths).map((item) => item.path);
}

/** Normalize a package name according to its ecosystem's equivalence rules. */
export function normalizeDependencyName(name: string, format: DependencyManifestFormat): string {
  const trimmed = name.trim().toLowerCase();
  if (format === "r_description") return trimmed;
  return trimmed.replace(/[-_.]+/g, "-");
}

function normalizeRConstraint(value: string): string {
  let trimmed = value.trim();
  if (trimmed.startsWith("(") && trimmed.endsWith(")")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed.replace(/\s+/g, " ");
}

/** Match a parsed dependency entry against an asserted package name and optional literal constraint. */
export function matchesDependencyEntry(
  format: DependencyManifestFormat,
  entry: ParsedDependencyEntry,
  assertedName: string,
  assertedConstraint: string | undefined,
): boolean {
  if (normalizeDependencyName(entry.name, format) !== normalizeDependencyName(assertedName, format)) {
    return false;
  }
  if (assertedConstraint === undefined) return true;
  if (format === "r_description") {
    return normalizeRConstraint(entry.constraint) === normalizeRConstraint(assertedConstraint);
  }
  if (format === "package_json") {
    return entry.constraint === assertedConstraint;
  }
  return entry.constraint.trim() === assertedConstraint.trim();
}

/** Parse a dependency manifest excerpt purely and deterministically without executing code. */
export function parseDependencyManifest(
  format: DependencyManifestFormat,
  rawExcerpt: string,
): ParsedDependencyManifest {
  const excerpt = rawExcerpt.startsWith("\uFEFF") ? rawExcerpt.slice(1) : rawExcerpt;
  switch (format) {
    case "package_json":
      return parsePackageJson(excerpt);
    case "requirements_txt":
      return parseRequirementsTxt(excerpt);
    case "pyproject_toml":
      return parsePyprojectToml(excerpt);
    case "setup_cfg":
      return parseSetupCfg(excerpt);
    case "setup_py":
      return parseSetupPy(excerpt);
    case "pipfile":
      return parsePipfile(excerpt);
    case "r_description":
      return parseRDescription(excerpt);
  }
}

function parsePackageJson(excerpt: string): ParsedDependencyManifest {
  const entries: ParsedDependencyEntry[] = [];
  const limitations: string[] = [];
  try {
    const parsed: unknown = JSON.parse(excerpt);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const section of PACKAGE_JSON_SECTIONS) {
        const sectionValue = (parsed as Record<string, unknown>)[section];
        if (sectionValue !== null && typeof sectionValue === "object" && !Array.isArray(sectionValue)) {
          for (const [name, constraint] of Object.entries(sectionValue as Record<string, unknown>)) {
            if (typeof constraint === "string") {
              entries.push({ name, constraint, section });
            }
          }
        }
      }
      return { format: "package_json", parseable: true, entries, limitations, incompleteCoverage: false };
    }
  } catch {
    // Handled below as incomplete/invalid JSON.
  }
  limitations.push("package.json excerpt was not complete valid JSON.");
  return { format: "package_json", parseable: false, entries, limitations, incompleteCoverage: true };
}

function stripEnvironmentMarker(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && index + 1 < raw.length) {
        index += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ";") {
      return raw.slice(0, index);
    }
  }
  return raw;
}

function isAsciiAlphaNum(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isPep508NameChar(ch: string): boolean {
  return isAsciiAlphaNum(ch) || ch === "." || ch === "_" || ch === "-";
}

function isPep508ExtraChar(ch: string): boolean {
  return isPep508NameChar(ch) || ch === "," || ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function parsePep508Requirement(raw: string): { name: string; constraint: string } | undefined {
  const withoutMarker = stripEnvironmentMarker(raw).trim();
  if (!withoutMarker) return undefined;
  if (!isAsciiAlphaNum(withoutMarker[0]!)) return undefined;
  let pos = 1;
  while (pos < withoutMarker.length && isPep508NameChar(withoutMarker[pos]!)) pos += 1;
  const name = withoutMarker.slice(0, pos);
  while (pos < withoutMarker.length && (withoutMarker[pos] === " " || withoutMarker[pos] === "\t")) pos += 1;
  if (withoutMarker[pos] === "[") {
    pos += 1;
    while (pos < withoutMarker.length && withoutMarker[pos] !== "]") {
      if (!isPep508ExtraChar(withoutMarker[pos]!)) return undefined;
      pos += 1;
    }
    if (withoutMarker[pos] !== "]") return undefined;
    pos += 1;
  }
  let constraint = withoutMarker.slice(pos).trim();
  if (constraint.startsWith("(") && constraint.endsWith(")")) {
    constraint = constraint.slice(1, -1).trim();
  }
  if (constraint !== "" && !/^(?:===|==|!=|~=|<=|>=|<|>|@)/.test(constraint)) {
    return undefined;
  }
  return { name, constraint };
}

function parseRequirementsTxt(excerpt: string): ParsedDependencyManifest {
  const entries: ParsedDependencyEntry[] = [];
  const limitations: string[] = [];
  let incompleteCoverage = false;

  const rawLines = excerpt.split(/\r?\n/);
  const logicalLines: string[] = [];
  let pending = "";
  for (const rawLine of rawLines) {
    if (pending === "") {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
    }
    const combined = pending + rawLine;
    if (combined.trimEnd().endsWith("\\") && !combined.trimStart().startsWith("#")) {
      const lastBackslash = combined.lastIndexOf("\\");
      pending = combined.slice(0, lastBackslash);
    } else {
      logicalLines.push(combined);
      pending = "";
    }
  }
  if (pending !== "") logicalLines.push(pending);

  for (const rawLine of logicalLines) {
    const line = rawLine.trim().split(/\s+#/, 1)[0]!.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("-") || /^(?:https?:|git\+|file:|svn\+|hg\+|bzr\+)/i.test(line)) {
      incompleteCoverage = true;
      addUnique(limitations, "requirements.txt includes an ignored include, option, or URL line; coverage may be incomplete.");
      continue;
    }
    const withoutHashes = line.replace(/\s+--hash=\S+/g, "").trim();
    const parsed = parsePep508Requirement(withoutHashes);
    if (!parsed) {
      incompleteCoverage = true;
      addUnique(limitations, "requirements.txt includes a line outside the supported narrow format.");
      continue;
    }
    entries.push({ name: parsed.name, constraint: parsed.constraint, section: "requirements" });
  }

  return { format: "requirements_txt", parseable: true, entries, limitations, incompleteCoverage };
}

type TomlObject = Record<string, unknown>;

class TomlDateTime {
  constructor(readonly raw: string) {}
}

function isPlainRecord(value: unknown): value is TomlObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function createTomlObject(): TomlObject {
  return Object.create(null) as TomlObject;
}

class TomlSyntaxError extends Error {}

const MAX_TOML_PARSE_DEPTH = 64;
const MAX_TOML_DEP_DEPTH = 6;
const MAX_TOML_DEP_NODES = 2_000;
const PIPFILE_RESERVED_TABLES = new Set(["source", "requires", "scripts", "pipenv"]);

class TomlParser {
  private pos = 0;
  private nestingDepth = 0;
  private readonly explicitTables = new WeakSet<TomlObject>();
  private readonly inlineTables = new WeakSet<TomlObject>();
  private readonly dottedTables = new WeakSet<TomlObject>();
  private readonly arrayTables = new WeakSet<unknown[]>();

  constructor(private readonly src: string) {}

  private withNesting<T>(fn: () => T): T {
    if (this.nestingDepth >= MAX_TOML_PARSE_DEPTH) {
      throw new TomlSyntaxError(`TOML nesting depth exceeded ${MAX_TOML_PARSE_DEPTH}`);
    }
    this.nestingDepth += 1;
    try {
      return fn();
    } finally {
      this.nestingDepth -= 1;
    }
  }

  parse(): TomlObject {
    const root = createTomlObject();
    let currentTable: TomlObject = root;

    while (true) {
      this.skipTriviaAndNewlines();
      if (this.eof()) break;

      if (this.peek() === "[") {
        if (this.src.startsWith("[[", this.pos)) {
          this.pos += 2;
          this.skipHorizontalSpace();
          const path = this.parseKeyPath();
          this.skipHorizontalSpace();
          if (!this.src.startsWith("]]", this.pos)) throw new TomlSyntaxError("Expected closing ]]");
          this.pos += 2;
          this.expectEndOfLine();
          currentTable = this.ensureArrayTable(root, path);
        } else {
          this.pos += 1;
          this.skipHorizontalSpace();
          const path = this.parseKeyPath();
          this.skipHorizontalSpace();
          if (this.peek() !== "]") throw new TomlSyntaxError("Expected closing ]");
          this.pos += 1;
          this.expectEndOfLine();
          currentTable = this.ensureTable(root, path);
        }
        continue;
      }

      const path = this.parseKeyPath();
      this.skipHorizontalSpace();
      if (this.peek() !== "=") throw new TomlSyntaxError("Expected = in TOML key-value pair");
      this.pos += 1;
      this.skipHorizontalSpace();
      const value = this.parseValue();
      this.expectEndOfLine();
      this.assignKeyPath(currentTable, path, value);
    }

    return root;
  }

  private eof(): boolean {
    return this.pos >= this.src.length;
  }

  private peek(offset = 0): string {
    return this.src[this.pos + offset] ?? "";
  }

  private skipHorizontalSpace(): void {
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === " " || ch === "\t") this.pos += 1;
      else break;
    }
  }

  private skipComment(): void {
    if (this.peek() === "#") {
      while (!this.eof() && this.peek() !== "\n" && this.peek() !== "\r") {
        this.pos += 1;
      }
    }
  }

  private skipTriviaAndNewlines(): void {
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        this.pos += 1;
      } else if (ch === "#") {
        this.skipComment();
      } else {
        break;
      }
    }
  }

  private expectEndOfLine(): void {
    this.skipHorizontalSpace();
    this.skipComment();
    if (this.eof()) return;
    if (this.peek() === "\r" && this.peek(1) === "\n") {
      this.pos += 2;
      return;
    }
    if (this.peek() === "\n") {
      this.pos += 1;
      return;
    }
    throw new TomlSyntaxError("Expected newline or EOF after TOML statement");
  }

  private parseKeyPath(): string[] {
    const parts: string[] = [this.parseSingleKey()];
    while (true) {
      this.skipHorizontalSpace();
      if (this.peek() !== ".") break;
      this.pos += 1;
      this.skipHorizontalSpace();
      parts.push(this.parseSingleKey());
    }
    return parts;
  }

  private parseSingleKey(): string {
    const ch = this.peek();
    if (ch === '"') return this.parseBasicString(false);
    if (ch === "'") return this.parseLiteralString(false);
    const start = this.pos;
    while (!this.eof() && /[A-Za-z0-9_-]/.test(this.peek())) {
      this.pos += 1;
    }
    if (this.pos === start) throw new TomlSyntaxError("Expected TOML key");
    return this.src.slice(start, this.pos);
  }

  private parseValue(): unknown {
    if (this.eof()) throw new TomlSyntaxError("Expected TOML value");
    const ch = this.peek();
    if (ch === '"') {
      return this.src.startsWith('"""', this.pos) ? this.parseBasicString(true) : this.parseBasicString(false);
    }
    if (ch === "'") {
      return this.src.startsWith("'''", this.pos) ? this.parseLiteralString(true) : this.parseLiteralString(false);
    }
    if (ch === "[") return this.parseArray();
    if (ch === "{") return this.parseInlineTable();
    return this.parseScalar();
  }

  private parseBasicString(multiline: boolean): string {
    this.pos += multiline ? 3 : 1;
    if (multiline) {
      if (this.peek() === "\r" && this.peek(1) === "\n") this.pos += 2;
      else if (this.peek() === "\n") this.pos += 1;
    }
    let out = "";
    while (!this.eof()) {
      if (multiline && this.src.startsWith('"""', this.pos)) {
        let quotes = 0;
        while (this.peek(quotes) === '"') quotes += 1;
        if (quotes >= 3 && quotes <= 5) {
          this.pos += quotes;
          return out + '"'.repeat(quotes - 3);
        }
        if (quotes > 5) throw new TomlSyntaxError("Invalid quotes in multiline string");
      }
      const ch = this.peek();
      if (!multiline && ch === '"') {
        this.pos += 1;
        return out;
      }
      if (!multiline && (ch === "\n" || ch === "\r")) {
        throw new TomlSyntaxError("Unterminated basic string");
      }
      if (ch === "\\") {
        this.pos += 1;
        if (this.eof()) throw new TomlSyntaxError("Unterminated string escape");
        const esc = this.peek();
        if (multiline && (esc === "\n" || esc === "\r" || esc === " " || esc === "\t")) {
          const saved = this.pos;
          while (!this.eof() && (this.peek() === " " || this.peek() === "\t")) this.pos += 1;
          if (this.peek() === "\r" && this.peek(1) === "\n") {
            this.pos += 2;
            while (!this.eof() && /[ \t\r\n]/.test(this.peek())) this.pos += 1;
            continue;
          }
          if (this.peek() === "\n") {
            this.pos += 1;
            while (!this.eof() && /[ \t\r\n]/.test(this.peek())) this.pos += 1;
            continue;
          }
          this.pos = saved;
          throw new TomlSyntaxError("Invalid line-ending backslash escape");
        }
        this.pos += 1;
        switch (esc) {
          case '"': out += '"'; break;
          case "\\": out += "\\"; break;
          case "b": out += "\b"; break;
          case "f": out += "\f"; break;
          case "n": out += "\n"; break;
          case "r": out += "\r"; break;
          case "t": out += "\t"; break;
          case "u": {
            const hex = this.src.slice(this.pos, this.pos + 4);
            if (!/^[0-9A-Fa-f]{4}$/.test(hex)) throw new TomlSyntaxError("Invalid \\u escape");
            out += String.fromCodePoint(Number.parseInt(hex, 16));
            this.pos += 4;
            break;
          }
          case "U": {
            const hex = this.src.slice(this.pos, this.pos + 8);
            if (!/^[0-9A-Fa-f]{8}$/.test(hex)) throw new TomlSyntaxError("Invalid \\U escape");
            const code = Number.parseInt(hex, 16);
            if (code > 0x10ffff) throw new TomlSyntaxError("Out of range \\U escape");
            out += String.fromCodePoint(code);
            this.pos += 8;
            break;
          }
          default:
            throw new TomlSyntaxError(`Invalid escape \\${esc}`);
        }
        continue;
      }
      out += ch;
      this.pos += 1;
    }
    throw new TomlSyntaxError("Unterminated basic string");
  }

  private parseLiteralString(multiline: boolean): string {
    this.pos += multiline ? 3 : 1;
    if (multiline) {
      if (this.peek() === "\r" && this.peek(1) === "\n") this.pos += 2;
      else if (this.peek() === "\n") this.pos += 1;
    }
    let out = "";
    while (!this.eof()) {
      if (multiline && this.src.startsWith("'''", this.pos)) {
        let quotes = 0;
        while (this.peek(quotes) === "'") quotes += 1;
        if (quotes >= 3 && quotes <= 5) {
          this.pos += quotes;
          return out + "'".repeat(quotes - 3);
        }
        if (quotes > 5) throw new TomlSyntaxError("Invalid quotes in multiline literal string");
      }
      const ch = this.peek();
      if (!multiline && ch === "'") {
        this.pos += 1;
        return out;
      }
      if (!multiline && (ch === "\n" || ch === "\r")) {
        throw new TomlSyntaxError("Unterminated literal string");
      }
      out += ch;
      this.pos += 1;
    }
    throw new TomlSyntaxError("Unterminated literal string");
  }

  private parseArray(): unknown[] {
    return this.withNesting(() => {
      this.pos += 1;
      const items: unknown[] = [];
      while (true) {
        this.skipTriviaAndNewlines();
        if (this.eof()) throw new TomlSyntaxError("Unterminated TOML array");
        if (this.peek() === "]") {
          this.pos += 1;
          return items;
        }
        items.push(this.parseValue());
        this.skipTriviaAndNewlines();
        if (this.peek() === ",") {
          this.pos += 1;
          continue;
        }
        if (this.peek() === "]") {
          this.pos += 1;
          return items;
        }
        throw new TomlSyntaxError("Expected , or ] in TOML array");
      }
    });
  }

  private parseInlineTable(): TomlObject {
    return this.withNesting(() => {
      this.pos += 1;
      const obj = createTomlObject();
      this.explicitTables.add(obj);
      this.inlineTables.add(obj);
      while (true) {
        this.skipTriviaAndNewlines();
        if (this.eof()) throw new TomlSyntaxError("Unterminated TOML inline table");
        if (this.peek() === "}") {
          this.pos += 1;
          return obj;
        }
        const path = this.parseKeyPath();
        this.skipHorizontalSpace();
        if (this.peek() !== "=") throw new TomlSyntaxError("Expected = in inline table");
        this.pos += 1;
        this.skipHorizontalSpace();
        const value = this.parseValue();
        this.assignKeyPath(obj, path, value);
        this.skipTriviaAndNewlines();
        if (this.peek() === ",") {
          this.pos += 1;
          continue;
        }
        if (this.peek() === "}") {
          this.pos += 1;
          return obj;
        }
        throw new TomlSyntaxError("Expected , or } in TOML inline table");
      }
    });
  }

  private parseScalar(): unknown {
    const start = this.pos;
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === "," || ch === "]" || ch === "}" || ch === "#" || ch === "\n" || ch === "\r") break;
      if (ch === " " || ch === "\t") {
        const datePrefix = this.src.slice(start, this.pos);
        if (/^\d{4}-\d{2}-\d{2}$/.test(datePrefix) && /^\s+\d{2}:\d{2}/.test(this.src.slice(this.pos))) {
          this.pos += 1;
          continue;
        }
        break;
      }
      this.pos += 1;
    }
    const raw = this.src.slice(start, this.pos).trim();
    if (!raw) throw new TomlSyntaxError("Empty TOML scalar");
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (/^[+-]?(?:inf|nan)$/.test(raw)) return raw === "-inf" ? -Infinity : raw.endsWith("inf") ? Infinity : Number.NaN;
    if (/^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/.test(raw)) return Number.parseInt(raw.slice(2).replace(/_/g, ""), 16);
    if (/^0o[0-7](?:_?[0-7])*$/.test(raw)) return Number.parseInt(raw.slice(2).replace(/_/g, ""), 8);
    if (/^0b[01](?:_?[01])*$/.test(raw)) return Number.parseInt(raw.slice(2).replace(/_/g, ""), 2);
    if (/^[+-]?\d(?:_?\d)*(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?$/.test(raw)) {
      return Number(raw.replace(/_/g, ""));
    }
    if (/^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/.test(raw)) {
      return new TomlDateTime(raw);
    }
    if (/^\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)) return new TomlDateTime(raw);
    throw new TomlSyntaxError(`Invalid TOML scalar: ${raw}`);
  }

  private resolveParent(root: TomlObject, path: string[], mode: "header" | "dotted"): TomlObject {
    let curr: TomlObject = root;
    for (let index = 0; index < path.length - 1; index += 1) {
      const seg = path[index]!;
      const existing = Object.prototype.hasOwnProperty.call(curr, seg) ? curr[seg] : undefined;
      if (existing === undefined) {
        const next = createTomlObject();
        if (mode === "dotted") this.dottedTables.add(next);
        curr[seg] = next;
        curr = next;
      } else if (Array.isArray(existing) && this.arrayTables.has(existing) && existing.length > 0 && isPlainRecord(existing[existing.length - 1])) {
        curr = existing[existing.length - 1] as TomlObject;
      } else if (isPlainRecord(existing)) {
        if (this.inlineTables.has(existing)) {
          throw new TomlSyntaxError(`Cannot modify TOML inline table at ${seg}`);
        }
        if (mode === "dotted" && this.explicitTables.has(existing)) {
          throw new TomlSyntaxError(`Cannot extend explicitly defined TOML table via dotted key at ${seg}`);
        }
        curr = existing;
      } else {
        throw new TomlSyntaxError(`TOML path conflict at ${seg}`);
      }
    }
    return curr;
  }

  private ensureTable(root: TomlObject, path: string[]): TomlObject {
    const parent = this.resolveParent(root, path, "header");
    const leaf = path[path.length - 1]!;
    const existing = Object.prototype.hasOwnProperty.call(parent, leaf) ? parent[leaf] : undefined;
    if (existing === undefined) {
      const created = createTomlObject();
      this.explicitTables.add(created);
      parent[leaf] = created;
      return created;
    }
    if (isPlainRecord(existing)) {
      if (this.explicitTables.has(existing) || this.dottedTables.has(existing)) {
        throw new TomlSyntaxError(`Duplicate TOML table definition at ${path.join(".")}`);
      }
      this.explicitTables.add(existing);
      return existing;
    }
    throw new TomlSyntaxError(`TOML table conflict at ${leaf}`);
  }

  private ensureArrayTable(root: TomlObject, path: string[]): TomlObject {
    const parent = this.resolveParent(root, path, "header");
    const leaf = path[path.length - 1]!;
    const existing = Object.prototype.hasOwnProperty.call(parent, leaf) ? parent[leaf] : undefined;
    let list: unknown[];
    if (existing === undefined) {
      list = [];
      this.arrayTables.add(list);
      parent[leaf] = list;
    } else if (Array.isArray(existing) && this.arrayTables.has(existing)) {
      list = existing;
    } else {
      throw new TomlSyntaxError(`TOML array-of-tables conflict at ${leaf}`);
    }
    const created = createTomlObject();
    this.explicitTables.add(created);
    list.push(created);
    return created;
  }

  private assignKeyPath(target: TomlObject, path: string[], value: unknown): void {
    const parent = this.resolveParent(target, path, "dotted");
    const leaf = path[path.length - 1]!;
    if (Object.prototype.hasOwnProperty.call(parent, leaf)) {
      throw new TomlSyntaxError(`Duplicate TOML key: ${leaf}`);
    }
    parent[leaf] = value;
  }
}

function getTomlPath(root: TomlObject, ...segments: string[]): unknown {
  let curr: unknown = root;
  for (const segment of segments) {
    if (!isPlainRecord(curr)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(curr, segment)) return undefined;
    curr = curr[segment];
  }
  return curr;
}

function extractPep508List(
  list: unknown,
  section: string,
  entries: ParsedDependencyEntry[],
  limitations: string[],
  includeContext?: {
    groupName: string;
    knownGroups: ReadonlySet<string>;
    edges: Map<string, string[]>;
  },
): boolean {
  if (!Array.isArray(list)) {
    addUnique(limitations, `Expected an array of dependency strings in [${section}].`);
    return true;
  }
  let incomplete = false;
  for (const item of list) {
    if (typeof item === "string") {
      const parsed = parsePep508Requirement(item);
      if (!parsed) {
        incomplete = true;
        addUnique(limitations, `pyproject.toml includes a dependency outside the supported PEP 508 format in [${section}].`);
        continue;
      }
      entries.push({ name: parsed.name, constraint: parsed.constraint, section });
    } else if (
      includeContext &&
      isPlainRecord(item) &&
      Object.keys(item).length === 1 &&
      typeof item["include-group"] === "string" &&
      item["include-group"].trim() !== ""
    ) {
      const normalizedTarget = normalizeDependencyName(item["include-group"], "pyproject_toml");
      if (!includeContext.knownGroups.has(normalizedTarget)) {
        incomplete = true;
        addUnique(limitations, "pyproject.toml dependency-groups references an undefined include-group.");
        continue;
      }
      const next = includeContext.edges.get(includeContext.groupName) ?? [];
      next.push(normalizedTarget);
      includeContext.edges.set(includeContext.groupName, next);
    } else {
      incomplete = true;
      addUnique(limitations, `pyproject.toml includes a non-string dependency entry in [${section}].`);
    }
  }
  return incomplete;
}

function hasDependencyGroupCycle(edges: ReadonlyMap<string, readonly string[]>): boolean {
  const state = new Map<string, 0 | 1 | 2>();
  const stack: Array<{ node: string; nextIndex: number }> = [];
  for (const startNode of edges.keys()) {
    if ((state.get(startNode) ?? 0) !== 0) continue;
    state.set(startNode, 1);
    stack.push({ node: startNode, nextIndex: 0 });
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const neighbors = edges.get(top.node) ?? [];
      if (top.nextIndex >= neighbors.length) {
        state.set(top.node, 2);
        stack.pop();
        continue;
      }
      const next = neighbors[top.nextIndex]!;
      top.nextIndex += 1;
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) return true;
      if (nextState === 0) {
        state.set(next, 1);
        stack.push({ node: next, nextIndex: 0 });
      }
    }
  }
  return false;
}

function extractSpecTableEntries(
  table: TomlObject,
  section: string,
  entries: ParsedDependencyEntry[],
  limitations: string[],
  prefix = "",
  depth = 0,
  budget: { remaining: number } = { remaining: MAX_TOML_DEP_NODES },
): boolean {
  if (depth > MAX_TOML_DEP_DEPTH || budget.remaining <= 0) {
    addUnique(limitations, `${section} exceeded static dependency table nesting/entry limits; coverage may be incomplete.`);
    return true;
  }
  let incomplete = false;
  for (const [key, value] of Object.entries(table)) {
    if (budget.remaining <= 0) {
      addUnique(limitations, `${section} exceeded static dependency table nesting/entry limits; coverage may be incomplete.`);
      return true;
    }
    budget.remaining -= 1;
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      entries.push({ name, constraint: value.trim(), section });
    } else if (Array.isArray(value)) {
      let pushed = false;
      for (const element of value) {
        if (budget.remaining <= 0) {
          addUnique(limitations, `${section} exceeded static dependency table nesting/entry limits; coverage may be incomplete.`);
          return true;
        }
        budget.remaining -= 1;
        if (typeof element === "string") {
          entries.push({ name, constraint: element.trim(), section });
          pushed = true;
        } else if (isPlainRecord(element)) {
          const constraint = typeof element.version === "string" ? element.version.trim() : "";
          entries.push({ name, constraint, section });
          pushed = true;
        } else {
          incomplete = true;
          addUnique(limitations, `${section} includes an unsupported array entry for ${name}.`);
        }
      }
      if (!pushed && value.length === 0) {
        entries.push({ name, constraint: "", section });
      }
    } else if (isPlainRecord(value)) {
      const keys = Object.keys(value);
      if (keys.length === 0 || keys.some((item) => SPEC_TABLE_KEYS.has(item.toLowerCase()))) {
        const constraint = typeof value.version === "string" ? value.version.trim() : "";
        entries.push({ name, constraint, section });
      } else {
        if (extractSpecTableEntries(value, section, entries, limitations, name, depth + 1, budget)) {
          incomplete = true;
        }
      }
    } else {
      incomplete = true;
      addUnique(limitations, `${section} includes an unsupported value for ${name}.`);
    }
  }
  return incomplete;
}

function parsePyprojectToml(excerpt: string): ParsedDependencyManifest {
  const entries: ParsedDependencyEntry[] = [];
  const limitations: string[] = [];
  let root: TomlObject;
  try {
    root = new TomlParser(excerpt).parse();
  } catch {
    limitations.push("pyproject.toml excerpt was not complete valid TOML.");
    return { format: "pyproject_toml", parseable: false, entries, limitations, incompleteCoverage: true };
  }

  let incompleteCoverage = false;

  const projectDynamic = getTomlPath(root, "project", "dynamic");
  if (projectDynamic !== undefined) {
    if (
      !Array.isArray(projectDynamic) ||
      projectDynamic.some((field) => field === "dependencies" || field === "optional-dependencies")
    ) {
      incompleteCoverage = true;
      addUnique(
        limitations,
        "pyproject.toml lists dependencies under [project].dynamic; static inspection cannot determine full dependency coverage.",
      );
    }
  }

  const projectDeps = getTomlPath(root, "project", "dependencies");
  if (projectDeps !== undefined) {
    if (extractPep508List(projectDeps, "project.dependencies", entries, limitations)) {
      incompleteCoverage = true;
    }
  }

  const optionalDeps = getTomlPath(root, "project", "optional-dependencies");
  if (isPlainRecord(optionalDeps)) {
    for (const [group, list] of Object.entries(optionalDeps)) {
      if (extractPep508List(list, `project.optional-dependencies.${group}`, entries, limitations)) {
        incompleteCoverage = true;
      }
    }
  }

  const depGroups = getTomlPath(root, "dependency-groups");
  if (isPlainRecord(depGroups)) {
    const knownGroups = new Set<string>();
    const groupEntries: Array<{ raw: string; normalized: string; list: unknown }> = [];
    for (const [group, list] of Object.entries(depGroups)) {
      const normalized = normalizeDependencyName(group, "pyproject_toml");
      if (knownGroups.has(normalized)) {
        incompleteCoverage = true;
        addUnique(limitations, "pyproject.toml dependency-groups contains duplicate normalized group names.");
      }
      knownGroups.add(normalized);
      groupEntries.push({ raw: group, normalized, list });
    }
    const edges = new Map<string, string[]>();
    for (const { raw, normalized, list } of groupEntries) {
      if (
        extractPep508List(list, `dependency-groups.${raw}`, entries, limitations, {
          groupName: normalized,
          knownGroups,
          edges,
        })
      ) {
        incompleteCoverage = true;
      }
    }
    if (hasDependencyGroupCycle(edges)) {
      incompleteCoverage = true;
      addUnique(limitations, "pyproject.toml dependency-groups contains an include-group cycle.");
    }
  }

  const poetryDeps = getTomlPath(root, "tool", "poetry", "dependencies");
  if (isPlainRecord(poetryDeps)) {
    if (extractSpecTableEntries(poetryDeps, "tool.poetry.dependencies", entries, limitations)) {
      incompleteCoverage = true;
    }
  }

  const poetryDevDeps = getTomlPath(root, "tool", "poetry", "dev-dependencies");
  if (isPlainRecord(poetryDevDeps)) {
    if (extractSpecTableEntries(poetryDevDeps, "tool.poetry.dev-dependencies", entries, limitations)) {
      incompleteCoverage = true;
    }
  }

  const poetryGroups = getTomlPath(root, "tool", "poetry", "group");
  if (isPlainRecord(poetryGroups)) {
    for (const [groupName, groupTable] of Object.entries(poetryGroups)) {
      if (!isPlainRecord(groupTable)) continue;
      const groupDeps = groupTable.dependencies;
      if (isPlainRecord(groupDeps)) {
        if (extractSpecTableEntries(groupDeps, `tool.poetry.group.${groupName}.dependencies`, entries, limitations)) {
          incompleteCoverage = true;
        }
      }
    }
  }

  return { format: "pyproject_toml", parseable: true, entries, limitations, incompleteCoverage };
}

function parsePipfile(excerpt: string): ParsedDependencyManifest {
  const entries: ParsedDependencyEntry[] = [];
  const limitations: string[] = [];
  let root: TomlObject;
  try {
    root = new TomlParser(excerpt).parse();
  } catch {
    limitations.push("Pipfile excerpt was not complete valid TOML.");
    return { format: "pipfile", parseable: false, entries, limitations, incompleteCoverage: true };
  }

  let incompleteCoverage = false;
  for (const [section, table] of Object.entries(root)) {
    if (!isPlainRecord(table) || PIPFILE_RESERVED_TABLES.has(section.toLowerCase())) continue;
    if (extractSpecTableEntries(table, section, entries, limitations)) {
      incompleteCoverage = true;
    }
  }
  return { format: "pipfile", parseable: true, entries, limitations, incompleteCoverage };
}

function lineIndentColumns(line: string): number {
  let cols = 0;
  for (const ch of line) {
    if (ch === " ") cols += 1;
    else if (ch === "\t") cols += 4;
    else break;
  }
  return cols;
}

function parseSetupCfg(excerpt: string): ParsedDependencyManifest {
  const entries: ParsedDependencyEntry[] = [];
  const limitations: string[] = [];
  const sections = Object.create(null) as Record<string, Record<string, string[]>>;

  let currentSection: string | undefined;
  let currentKey: string | undefined;
  let currentKeyIndent: number | undefined;
  let currentValues: string[] = [];

  const flushKey = () => {
    if (currentSection !== undefined && currentKey !== undefined) {
      const table = sections[currentSection] ?? (sections[currentSection] = Object.create(null) as Record<string, string[]>);
      table[currentKey] = currentValues;
    }
    currentKey = undefined;
    currentKeyIndent = undefined;
    currentValues = [];
  };

  for (const rawLine of excerpt.split(/\r?\n/)) {
    if (/^\s*$/.test(rawLine) || /^\s*[#;]/.test(rawLine)) continue;
    const indent = lineIndentColumns(rawLine);
    const contentLine = rawLine.slice(rawLine.search(/\S/));
    if (indent === 0 && contentLine.startsWith("[")) {
      const header = contentLine.match(/^\[([^\]\r\n]+)\]\s*(?:[#;].*)?$/);
      if (!header) {
        limitations.push("setup.cfg excerpt was not complete valid INI syntax.");
        return { format: "setup_cfg", parseable: false, entries, limitations, incompleteCoverage: true };
      }
      flushKey();
      currentSection = header[1]!.trim().toLowerCase();
      continue;
    }
    if (currentSection !== undefined && currentKey !== undefined && currentKeyIndent !== undefined && indent > currentKeyIndent) {
      const cleaned = contentLine.replace(/\s+#.*$/, "").trim();
      if (cleaned) currentValues.push(cleaned);
      continue;
    }
    const kv = contentLine.match(/^([^=:\s][^=:]*?)\s*([=:])\s*(.*)$/);
    if (!kv || currentSection === undefined) {
      limitations.push("setup.cfg excerpt was not complete valid INI syntax.");
      return { format: "setup_cfg", parseable: false, entries, limitations, incompleteCoverage: true };
    }
    flushKey();
    currentKey = kv[1]!.trim().toLowerCase();
    currentKeyIndent = indent;
    const initial = kv[3]!.replace(/\s+#.*$/, "").trim();
    if (initial) currentValues.push(initial);
  }
  flushKey();

  let incompleteCoverage = false;
  const collectItems = (items: string[] | undefined, sectionLabel: string) => {
    for (const item of items ?? []) {
      if (/^file:/i.test(item)) {
        incompleteCoverage = true;
        addUnique(limitations, "setup.cfg references an external file directive; coverage may be incomplete.");
        continue;
      }
      const parsed = parsePep508Requirement(item);
      if (!parsed) {
        incompleteCoverage = true;
        addUnique(limitations, "setup.cfg includes a dependency line outside the supported narrow format.");
        continue;
      }
      entries.push({ name: parsed.name, constraint: parsed.constraint, section: sectionLabel });
    }
  };

  const options = sections.options;
  if (options?.install_requires) {
    collectItems(options.install_requires, "options.install_requires");
  }
  const extras = sections["options.extras_require"];
  if (extras) {
    for (const [group, items] of Object.entries(extras)) {
      collectItems(items, `options.extras_require.${group}`);
    }
  }

  return { format: "setup_cfg", parseable: true, entries, limitations, incompleteCoverage };
}

interface PyToken {
  kind: "ident" | "string" | "punct" | "other";
  value: string;
  depth: number;
  lineStart: boolean;
  sameLineContinuation?: boolean;
  indent: number;
  isStaticString?: boolean;
  isFString?: boolean;
}

type StaticVarValue =
  | { kind: "static"; items: string[]; defStart: number; defEnd: number }
  | { kind: "dynamic"; defStart: number; defEnd: number };

const PACKAGING_SETUP_MODULES = new Set([
  "setuptools",
  "distutils.core",
  "numpy.distutils.core",
  "skbuild",
]);

const PACKAGING_IMPORT_PARENTS = new Set(["distutils", "numpy.distutils"]);

const CLOSING_BRACKET: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
};

function decodePythonStringBody(raw: string, isRaw: boolean): string {
  if (isRaw) return raw;
  let out = "";
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index]!;
    if (ch !== "\\" || index + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[index + 1]!;
    index += 1;
    switch (next) {
      case "\n": break;
      case "\r": if (raw[index + 1] === "\n") index += 1; break;
      case "\\": out += "\\"; break;
      case "'": out += "'"; break;
      case '"': out += '"'; break;
      case "a": out += "\x07"; break;
      case "b": out += "\b"; break;
      case "f": out += "\f"; break;
      case "n": out += "\n"; break;
      case "r": out += "\r"; break;
      case "t": out += "\t"; break;
      case "v": out += "\v"; break;
      default: out += "\\" + next; break;
    }
  }
  return out;
}

const PY_IDENT_RE = /[\p{ID_Start}_][\p{ID_Continue}]*/uy;

function tokenizePython(src: string): PyToken[] | undefined {
  const tokens: PyToken[] = [];
  const bracketStack: string[] = [];
  let pos = 0;
  let atLineStart = true;
  let isSameLineContinuation = false;
  let lineIndent = 0;
  let readingIndent = true;

  while (pos < src.length) {
    const ch = src[pos]!;
    if (ch === " " || ch === "\t") {
      if (readingIndent && bracketStack.length === 0) {
        lineIndent += ch === "\t" ? 4 : 1;
      }
      pos += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      pos += 1;
      if (bracketStack.length === 0) {
        atLineStart = true;
        isSameLineContinuation = false;
        lineIndent = 0;
        readingIndent = true;
      }
      continue;
    }
    if (ch === "#") {
      while (pos < src.length && src[pos] !== "\n" && src[pos] !== "\r") pos += 1;
      continue;
    }
    if (ch === "\\" && (src[pos + 1] === "\n" || (src[pos + 1] === "\r" && src[pos + 2] === "\n"))) {
      pos += src[pos + 1] === "\r" ? 3 : 2;
      continue;
    }

    const lineStart = atLineStart;
    const sameLineContinuation = lineStart && isSameLineContinuation;
    const indent = lineIndent;
    atLineStart = false;
    isSameLineContinuation = false;
    readingIndent = false;

    const strMatch = src.slice(pos).match(/^([rRuUbBfFtT]{0,2})("""|'''|"|')/);
    if (strMatch) {
      const prefix = strMatch[1]!;
      const quote = strMatch[2]!;
      const isTriple = quote.length === 3;
      const isRaw = /r/i.test(prefix);
      const isFString = /[fFtT]/.test(prefix);
      const isStaticString = !isFString && !/b/i.test(prefix);
      pos += prefix.length + quote.length;
      const bodyStart = pos;
      let closed = false;
      while (pos < src.length) {
        if (isFString && src[pos] === "{") {
          if (src[pos + 1] === "{") {
            pos += 2;
            continue;
          }
          // PEP 701/750 f-strings and t-strings allow arbitrary nested expressions
          // and reused quote delimiters inside `{...}`; fail closed so string
          // contents can never be tokenized as top-level calls.
          return undefined;
        }
        if (isTriple) {
          if (src.startsWith(quote, pos)) {
            const body = src.slice(bodyStart, pos);
            pos += 3;
            tokens.push({
              kind: "string",
              value: decodePythonStringBody(body, isRaw),
              depth: bracketStack.length,
              lineStart,
              sameLineContinuation,
              indent,
              isStaticString,
              isFString,
            });
            closed = true;
            break;
          }
          if (src[pos] === "\\" && pos + 1 < src.length) {
            pos += 2;
            continue;
          }
          pos += 1;
        } else {
          const cur = src[pos]!;
          if (cur === "\n" || cur === "\r") return undefined;
          if (cur === quote) {
            const body = src.slice(bodyStart, pos);
            pos += 1;
            tokens.push({
              kind: "string",
              value: decodePythonStringBody(body, isRaw),
              depth: bracketStack.length,
              lineStart,
              sameLineContinuation,
              indent,
              isStaticString,
              isFString,
            });
            closed = true;
            break;
          }
          if (cur === "\\" && pos + 1 < src.length) {
            pos += 2;
            continue;
          }
          pos += 1;
        }
      }
      if (!closed) return undefined;
      continue;
    }

    PY_IDENT_RE.lastIndex = pos;
    const identMatch = PY_IDENT_RE.exec(src);
    if (identMatch) {
      tokens.push({
        kind: "ident",
        value: identMatch[0].normalize("NFKC"),
        depth: bracketStack.length,
        lineStart,
        sameLineContinuation,
        indent,
      });
      pos += identMatch[0].length;
      continue;
    }
    if ((src.codePointAt(pos) ?? 0) > 0x7f) {
      // Non-ASCII code point outside strings/comments that isn't a valid identifier start: fail closed.
      return undefined;
    }

    if (ch === "(" || ch === "[" || ch === "{") {
      const depth = bracketStack.length;
      bracketStack.push(CLOSING_BRACKET[ch]!);
      tokens.push({ kind: "punct", value: ch, depth, lineStart, sameLineContinuation, indent });
      pos += 1;
      continue;
    }

    if (ch === ")" || ch === "]" || ch === "}") {
      const expected = bracketStack.pop();
      if (expected !== ch) return undefined;
      tokens.push({ kind: "punct", value: ch, depth: bracketStack.length, lineStart, sameLineContinuation, indent });
      pos += 1;
      continue;
    }

    const twoChar = src.slice(pos, pos + 2);
    if (twoChar === "==" || twoChar === "!=" || twoChar === "<=" || twoChar === ">=" || twoChar === "+=" || twoChar === "**") {
      tokens.push({ kind: "punct", value: twoChar, depth: bracketStack.length, lineStart, sameLineContinuation, indent });
      pos += 2;
      continue;
    }

    if (",=:;.+*".includes(ch)) {
      tokens.push({ kind: "punct", value: ch, depth: bracketStack.length, lineStart, sameLineContinuation, indent });
      pos += 1;
      if (ch === ";" && bracketStack.length === 0) {
        atLineStart = true;
        isSameLineContinuation = true;
      }
      continue;
    }

    tokens.push({ kind: "other", value: ch, depth: bracketStack.length, lineStart, sameLineContinuation, indent });
    pos += 1;
  }

  if (bracketStack.length > 0) return undefined;
  return tokens;
}

function findMatchingClose(tokens: readonly PyToken[], openIdx: number): number {
  const openDepth = tokens[openIdx]!.depth;
  const expectedClose = CLOSING_BRACKET[tokens[openIdx]!.value];
  for (let index = openIdx + 1; index < tokens.length; index += 1) {
    if (tokens[index]!.depth === openDepth && tokens[index]!.value === expectedClose) {
      return index;
    }
  }
  return -1;
}

function parseStaticStringSequence(
  tokens: readonly PyToken[],
  openIdx: number,
): { kind: "static"; items: string[]; endIdx: number } | { kind: "dynamic"; endIdx: number } {
  const closeIdx = findMatchingClose(tokens, openIdx);
  if (closeIdx === -1) return { kind: "dynamic", endIdx: tokens.length - 1 };
  const innerDepth = tokens[openIdx]!.depth + 1;
  const items: string[] = [];
  let currentParts: string[] = [];
  let sawValueInItem = false;

  for (let index = openIdx + 1; index < closeIdx; index += 1) {
    const token = tokens[index]!;
    if (token.depth === innerDepth && token.kind === "punct" && token.value === ",") {
      if (!sawValueInItem) return { kind: "dynamic", endIdx: closeIdx };
      items.push(currentParts.join(""));
      currentParts = [];
      sawValueInItem = false;
      continue;
    }
    if (token.depth === innerDepth && token.kind === "string" && token.isStaticString) {
      currentParts.push(token.value);
      sawValueInItem = true;
      continue;
    }
    return { kind: "dynamic", endIdx: closeIdx };
  }

  if (sawValueInItem) items.push(currentParts.join(""));
  return { kind: "static", items, endIdx: closeIdx };
}

function isPyKeywordArgName(tokens: readonly PyToken[], index: number): boolean {
  const token = tokens[index];
  if (!token || token.kind !== "ident" || token.depth === 0 || index === 0) return false;
  const prev = tokens[index - 1]!;
  const next = tokens[index + 1];
  const prevMatches =
    (prev.value === "(" && prev.depth === token.depth - 1) ||
    (prev.value === "," && prev.depth === token.depth);
  return prevMatches && next?.kind === "punct" && next.value === "=";
}

function readPyDottedName(
  tokens: readonly PyToken[],
  start: number,
  end: number,
): { name: string; next: number } | undefined {
  let cursor = start;
  if (cursor >= end || tokens[cursor]?.kind !== "ident") return undefined;
  const parts = [tokens[cursor]!.value];
  cursor += 1;
  while (cursor + 1 < end && tokens[cursor]?.value === "." && tokens[cursor + 1]?.kind === "ident") {
    parts.push(tokens[cursor + 1]!.value);
    cursor += 2;
  }
  return { name: parts.join("."), next: cursor };
}

const PY_DYNAMIC_BUILTINS = new Set([
  "exec",
  "eval",
  "compile",
  "globals",
  "locals",
  "vars",
  "setattr",
  "delattr",
]);

const PY_CONTROL_HEADERS = new Set([
  "if",
  "elif",
  "else",
  "for",
  "while",
  "try",
  "except",
  "finally",
  "with",
]);

function classifyMatchHeader(
  tokens: readonly PyToken[],
  start: number,
  end: number,
): { kind: "header" | "ambiguous"; colonIdx: number } | { kind: "none" } {
  const first = tokens[start];
  if (!first || first.sameLineContinuation || first.kind !== "ident" || first.value !== "match" || end - start < 3) {
    return { kind: "none" };
  }
  const second = tokens[start + 1];
  const last = tokens[end - 1];
  if (!last || last.kind !== "punct" || last.value !== ":" || last.depth !== 0) {
    return { kind: "none" };
  }
  if (second?.kind === "punct" && (second.value === "=" || second.value === "+=" || second.value === ":" || second.value === ";" || second.value === ",")) {
    return { kind: "none" };
  }
  let pendingLambdaColons = 0;
  for (let cursor = start + 1; cursor < end - 1; cursor += 1) {
    const t = tokens[cursor]!;
    if (t.depth !== 0) continue;
    if (t.kind === "punct" && t.value === ":" && tokens[cursor + 1]?.kind === "punct" && tokens[cursor + 1]?.value === "=") {
      cursor += 1;
      continue;
    }
    if (t.kind === "ident" && t.value === "lambda") {
      pendingLambdaColons += 1;
      continue;
    }
    if (t.kind === "punct" && t.value === ":") {
      if (pendingLambdaColons > 0) {
        pendingLambdaColons -= 1;
      } else {
        return { kind: "ambiguous", colonIdx: end - 1 };
      }
      continue;
    }
    if (t.kind === "punct" && (t.value === ";" || t.value === "+=" || (t.value === "=" && pendingLambdaColons === 0))) {
      return { kind: "ambiguous", colonIdx: end - 1 };
    }
  }
  if (pendingLambdaColons > 0) {
    return { kind: "ambiguous", colonIdx: end - 1 };
  }
  return { kind: "header", colonIdx: end - 1 };
}

function findCaseHeaderColon(
  tokens: readonly PyToken[],
  start: number,
  end: number,
  frame: { readonly matchIndent: number; readonly caseIndent?: number } | undefined,
): number {
  const first = tokens[start];
  if (!frame || !first || first.sameLineContinuation || first.kind !== "ident" || first.value !== "case") {
    return -1;
  }
  if (first.indent <= frame.matchIndent) {
    return -1;
  }
  if (frame.caseIndent !== undefined && first.indent !== frame.caseIndent) {
    return -1;
  }
  let pendingLambdaColons = 0;
  for (let cursor = start + 1; cursor < end; cursor += 1) {
    const t = tokens[cursor]!;
    if (t.depth !== 0) continue;
    if (t.kind === "punct" && t.value === ":" && tokens[cursor + 1]?.kind === "punct" && tokens[cursor + 1]?.value === "=") {
      cursor += 1;
      continue;
    }
    if (t.kind === "ident" && t.value === "lambda") {
      pendingLambdaColons += 1;
      continue;
    }
    if (t.kind === "punct" && t.value === ":") {
      if (pendingLambdaColons > 0) {
        pendingLambdaColons -= 1;
        continue;
      }
      return cursor > start + 1 ? cursor : -1;
    }
    if (t.kind === "punct" && (t.value === ";" || t.value === "+=" || (t.value === "=" && pendingLambdaColons === 0))) {
      return -1;
    }
  }
  return -1;
}

function extractCaseCaptureNames(tokens: readonly PyToken[], start: number, colonIdx: number): string[] {
  let patternEnd = colonIdx;
  for (let cursor = start + 1; cursor < colonIdx; cursor += 1) {
    const t = tokens[cursor]!;
    if (t.depth === 0 && t.kind === "ident" && t.value === "if") {
      patternEnd = cursor;
      break;
    }
  }
  const names: string[] = [];
  for (let cursor = start + 1; cursor < patternEnd; cursor += 1) {
    const t = tokens[cursor]!;
    if (t.kind !== "ident") continue;
    if (t.value === "None" || t.value === "True" || t.value === "False" || t.value === "_" || t.value === "as") {
      continue;
    }
    const prev = cursor > start + 1 ? tokens[cursor - 1] : undefined;
    const next = cursor + 1 < patternEnd ? tokens[cursor + 1] : undefined;
    if (prev?.kind === "punct" && prev.value === ".") continue;
    if (next?.kind === "punct" && (next.value === "." || next.value === "(" || next.value === "=")) continue;
    names.push(t.value);
  }
  return names;
}

function findHeaderColonIndex(tokens: readonly PyToken[], start: number, end: number): number {
  let pendingLambdaColons = 0;
  for (let cursor = start + 1; cursor < end; cursor += 1) {
    const t = tokens[cursor]!;
    if (t.depth !== 0) continue;
    if (t.kind === "punct" && t.value === ":" && tokens[cursor + 1]?.kind === "punct" && tokens[cursor + 1]?.value === "=") {
      cursor += 1;
      continue;
    }
    if (t.kind === "ident" && t.value === "lambda") {
      pendingLambdaColons += 1;
      continue;
    }
    if (t.kind === "punct" && t.value === ":") {
      if (pendingLambdaColons > 0) {
        pendingLambdaColons -= 1;
        continue;
      }
      return cursor;
    }
  }
  return -1;
}

function collectFromPackagingAliases(
  tokens: readonly PyToken[],
  fromIdx: number,
  end: number,
  everBoundPackagingAliases: Set<string>,
): void {
  if (tokens[fromIdx]?.kind !== "ident" || tokens[fromIdx]?.value !== "from") return;
  const mod = readPyDottedName(tokens, fromIdx + 1, end);
  if (!mod || !PACKAGING_SETUP_MODULES.has(mod.name) || tokens[mod.next]?.kind !== "ident" || tokens[mod.next]?.value !== "import") {
    return;
  }
  let cursor = mod.next + 1;
  const limit = tokens[cursor]?.value === "(" ? findMatchingClose(tokens, cursor) : end;
  if (tokens[cursor]?.value === "(" && limit !== -1) cursor += 1;
  while (cursor < limit) {
    const item = tokens[cursor];
    if (!item || item.kind !== "ident") {
      cursor += 1;
      continue;
    }
    const importedName = item.value;
    cursor += 1;
    let bound = importedName;
    if (cursor < limit && tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "as" && tokens[cursor + 1]?.kind === "ident") {
      bound = tokens[cursor + 1]!.value;
      cursor += 2;
    }
    if (importedName === "setup") {
      everBoundPackagingAliases.add(bound);
    }
  }
}

function extractHeaderBoundNames(tokens: readonly PyToken[], start: number, end: number): string[] {
  const first = tokens[start];
  if (!first || first.kind !== "ident") return [];
  const headerColon = findHeaderColonIndex(tokens, start, end);
  if (headerColon === -1) return [];
  const isAsync = first.value === "async";
  const kw = isAsync ? tokens[start + 1] : first;
  if (!kw || kw.kind !== "ident") return [];
  const kwIdx = isAsync ? start + 1 : start;
  const names: string[] = [];
  const pushTargetRange = (rangeStart: number, rangeEnd: number) => {
    for (let cursor = rangeStart; cursor < rangeEnd; cursor += 1) {
      const t = tokens[cursor]!;
      if (t.kind !== "ident") continue;
      const prev = cursor > rangeStart ? tokens[cursor - 1] : undefined;
      const next = cursor + 1 < rangeEnd ? tokens[cursor + 1] : undefined;
      if (prev?.kind === "punct" && prev.value === ".") continue;
      if (next?.kind === "punct" && next.value === ".") continue;
      names.push(t.value);
    }
  };
  if (kw.value === "for") {
    let inIdx = -1;
    for (let cursor = kwIdx + 1; cursor < headerColon; cursor += 1) {
      const t = tokens[cursor]!;
      if (t.depth === 0 && t.kind === "ident" && t.value === "in") {
        inIdx = cursor;
        break;
      }
    }
    if (inIdx !== -1) pushTargetRange(kwIdx + 1, inIdx);
    return names;
  }
  if (kw.value === "with" || (!isAsync && kw.value === "except")) {
    for (let cursor = kwIdx + 1; cursor < headerColon; cursor += 1) {
      const t = tokens[cursor]!;
      if (t.kind !== "ident" || t.value !== "as") continue;
      const asDepth = t.depth;
      let targetEnd = headerColon;
      for (let scan = cursor + 1; scan < headerColon; scan += 1) {
        const inner = tokens[scan]!;
        if (inner.depth < asDepth || (inner.depth === asDepth && inner.kind === "punct" && (inner.value === "," || inner.value === ":"))) {
          targetEnd = scan;
          break;
        }
      }
      pushTargetRange(cursor + 1, targetEnd);
      cursor = targetEnd;
    }
  }
  return names;
}

function isMainGuardHeader(tokens: readonly PyToken[], start: number, end: number): boolean {
  if (end - start < 5) return false;
  const t0 = tokens[start];
  const t1 = tokens[start + 1];
  const t2 = tokens[start + 2];
  const t3 = tokens[start + 3];
  const t4 = tokens[start + 4];
  if (!t0 || t0.kind !== "ident" || t0.value !== "if") return false;
  if (!t2 || t2.kind !== "punct" || t2.value !== "==") return false;
  if (!t4 || t4.kind !== "punct" || t4.value !== ":") return false;
  const leftMain = t1?.kind === "ident" && t1.value === "__name__" && t3?.kind === "string" && t3.isStaticString && t3.value === "__main__";
  const rightMain = t1?.kind === "string" && t1.isStaticString && t1.value === "__main__" && t3?.kind === "ident" && t3.value === "__name__";
  return Boolean(leftMain || rightMain);
}

function isDirectUnconditionalCall(
  tokens: readonly PyToken[],
  stmtStart: number,
  stmtEnd: number,
  calleeStart: number,
  openIdx: number,
  closeCall: number,
  isMainGuard: boolean,
): boolean {
  if (calleeStart < 0 || tokens[openIdx]!.depth !== 0) return false;
  const effectiveEnd = tokens[stmtEnd - 1]?.kind === "punct" && tokens[stmtEnd - 1]?.value === ";"
    ? stmtEnd - 1
    : stmtEnd;
  if (closeCall + 1 !== effectiveEnd) return false;
  const exprStart = isMainGuard && effectiveEnd > stmtStart + 5 ? stmtStart + 5 : stmtStart;
  if (calleeStart === exprStart) return true;
  return (
    calleeStart === exprStart + 2 &&
    tokens[exprStart]?.kind === "ident" &&
    tokens[exprStart + 1]?.kind === "punct" &&
    tokens[exprStart + 1]?.value === "="
  );
}

function isInsideLambdaInStatement(tokens: readonly PyToken[], stmtStart: number, openIdx: number): boolean {
  const callDepth = tokens[openIdx]!.depth;
  let minSeenDepth = callDepth;
  let sawColonAtLambdaDepth = false;
  for (let index = openIdx - 1; index >= stmtStart; index -= 1) {
    const token = tokens[index]!;
    if (token.depth > minSeenDepth) continue;
    if (token.depth < minSeenDepth) {
      minSeenDepth = token.depth;
      sawColonAtLambdaDepth = false;
    }
    if (token.depth === minSeenDepth) {
      if (token.kind === "punct" && (token.value === "," || token.value === ";")) {
        sawColonAtLambdaDepth = false;
      } else if (token.kind === "punct" && token.value === ":") {
        sawColonAtLambdaDepth = true;
      } else if (token.kind === "ident" && token.value === "lambda" && sawColonAtLambdaDepth) {
        return true;
      }
    }
  }
  return false;
}

function parseSetupPy(excerpt: string): ParsedDependencyManifest {
  const entries: ParsedDependencyEntry[] = [];
  const limitations: string[] = [];
  const tokens = tokenizePython(excerpt);
  if (!tokens) {
    limitations.push("setup.py excerpt was not complete valid Python syntax.");
    return { format: "setup_py", parseable: false, entries, limitations, incompleteCoverage: true };
  }

  const topLevelVars = new Map<string, StaticVarValue>();
  const unsafeVars = new Set<string>();
  const packagingSetupAliases = new Set<string>();
  const moduleAliases = new Map<string, string>();
  const verifiedDottedModules = new Set<string>();
  const everBoundPackagingAliases = new Set<string>();
  const globalMutatedNames = new Set<string>();
  let packagingModuleAttrTainted = false;
  let fileHasUnsafeDynamicBindings = false;
  let hasFStringExpr = false;
  let hasDynamicExec = false;

  const statements: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index]!.depth === 0 && tokens[index]!.lineStart) {
      if (statements.length > 0) statements[statements.length - 1]!.end = index;
      statements.push({ start: index, end: tokens.length });
    }
  }

  // Pre-scan for f-string expressions, dynamic builtins, future packaging aliases, and `global` declarations.
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === "string" && token.isFString && token.value.includes("{")) {
      hasFStringExpr = true;
      if (/[(\[:]|\b(?:exec|eval|globals|locals|vars|setattr|delattr|setup)\b|:=/.test(token.value)) {
        fileHasUnsafeDynamicBindings = true;
      }
    }
    if (token.kind === "ident" && PY_DYNAMIC_BUILTINS.has(token.value)) {
      hasDynamicExec = true;
      if (token.value === "setattr" || token.value === "delattr") {
        packagingModuleAttrTainted = true;
      }
      if (token.value === "globals" || token.value === "exec" || token.value === "eval") {
        fileHasUnsafeDynamicBindings = true;
      }
    }
  }

  for (const stmt of statements) {
    const first = tokens[stmt.start]!;
    if (first.kind === "ident" && first.value === "global") {
      for (let cursor = stmt.start + 1; cursor < stmt.end; cursor += 1) {
        const t = tokens[cursor]!;
        if (t.kind === "ident") {
          globalMutatedNames.add(t.value);
          unsafeVars.add(t.value);
        }
      }
    }
    if (first.kind === "ident" && first.value === "from") {
      collectFromPackagingAliases(tokens, stmt.start, stmt.end, everBoundPackagingAliases);
    }
    for (let cursor = stmt.start + 1; cursor < stmt.end - 1; cursor += 1) {
      const t = tokens[cursor]!;
      if (t.depth === 0 && t.kind === "punct" && t.value === ":") {
        if (tokens[cursor + 1]?.kind === "punct" && tokens[cursor + 1]?.value === "=") {
          cursor += 1;
          continue;
        }
        if (tokens[cursor + 1]?.kind === "ident" && tokens[cursor + 1]?.value === "from") {
          collectFromPackagingAliases(tokens, cursor + 1, stmt.end, everBoundPackagingAliases);
        }
      }
    }
  }

  let incompleteCoverage = false;
  let foundInstallRequires = false;
  let sawUnpackedKwargs = false;
  let sawWildcardPackagingImport = false;

  const pushStaticItems = (items: readonly string[]) => {
    for (const item of items) {
      const parsed = parsePep508Requirement(item);
      if (!parsed) {
        incompleteCoverage = true;
        addUnique(limitations, "setup.py includes an install_requires entry outside the supported PEP 508 format.");
        continue;
      }
      entries.push({ name: parsed.name, constraint: parsed.constraint, section: "install_requires" });
    }
  };

  const shadowBinding = (name: string) => {
    packagingSetupAliases.delete(name);
    moduleAliases.delete(name);
    for (const mod of verifiedDottedModules) {
      if (mod === name || mod.startsWith(`${name}.`)) {
        verifiedDottedModules.delete(mod);
      }
    }
  };

  const classifyCallAt = (openIdx: number): { verified: boolean; setupLike: boolean; calleeStart: number } => {
    if (openIdx <= 0) return { verified: false, setupLike: false, calleeStart: -1 };
    const callDepth = tokens[openIdx]!.depth;
    let cursor = openIdx - 1;
    if (tokens[cursor]?.kind !== "ident" || tokens[cursor]!.depth !== callDepth) {
      return { verified: false, setupLike: false, calleeStart: -1 };
    }
    const parts = [tokens[cursor]!.value];
    while (
      cursor >= 2 &&
      tokens[cursor - 1]?.value === "." &&
      tokens[cursor - 1]!.depth === callDepth &&
      tokens[cursor - 2]?.kind === "ident" &&
      tokens[cursor - 2]!.depth === callDepth
    ) {
      cursor -= 2;
      parts.unshift(tokens[cursor]!.value);
    }
    const calleeStart = cursor;
    const beforeChain = cursor > 0 ? tokens[cursor - 1] : undefined;
    if (beforeChain?.value === "." || (beforeChain?.kind === "ident" && (beforeChain.value === "def" || beforeChain.value === "class"))) {
      return { verified: false, setupLike: false, calleeStart: -1 };
    }

    const setupLike =
      parts.at(-1) === "setup" ||
      (parts.length === 1 && everBoundPackagingAliases.has(parts[0]!));

    if (fileHasUnsafeDynamicBindings || sawWildcardPackagingImport) {
      return { verified: false, setupLike, calleeStart };
    }

    if (parts.length === 1) {
      const fn = parts[0]!;
      return {
        verified: packagingSetupAliases.has(fn) && !globalMutatedNames.has(fn),
        setupLike,
        calleeStart,
      };
    }

    if (parts.at(-1) !== "setup" || packagingModuleAttrTainted || globalMutatedNames.has(parts[0]!)) {
      return { verified: false, setupLike, calleeStart };
    }
    const prefix = parts.slice(0, -1).join(".");
    if (verifiedDottedModules.has(prefix)) {
      return { verified: true, setupLike, calleeStart };
    }
    const resolvedBase = moduleAliases.get(parts[0]!);
    if (!resolvedBase) return { verified: false, setupLike, calleeStart };
    const fullModule = parts.length === 2 ? resolvedBase : `${resolvedBase}.${parts.slice(1, -1).join(".")}`;
    return { verified: PACKAGING_SETUP_MODULES.has(fullModule), setupLike, calleeStart };
  };

  const packagingCalls: Array<{
    openIdx: number;
    closeIdx: number;
    insideDef: boolean;
    unreachable: boolean;
    directInstallRequires: Array<{ rhsStart: number; argEnd: number }>;
  }> = [];

  const defClassIndents: number[] = [];
  const nonMainControlIndents: number[] = [];
  const matchFrames: Array<{ matchIndent: number; caseIndent?: number }> = [];
  let sawUnconditionalAbort = false;

  for (const stmt of statements) {
    const first = tokens[stmt.start]!;
    if (!first.sameLineContinuation) {
      while (defClassIndents.length > 0 && first.indent <= defClassIndents.at(-1)!) {
        defClassIndents.pop();
      }
      while (nonMainControlIndents.length > 0 && first.indent <= nonMainControlIndents.at(-1)!) {
        nonMainControlIndents.pop();
      }
      while (matchFrames.length > 0 && first.indent <= matchFrames.at(-1)!.matchIndent) {
        matchFrames.pop();
      }
    }

    const isAsyncDefHeader =
      first.kind === "ident" &&
      first.value === "async" &&
      tokens[stmt.start + 1]?.kind === "ident" &&
      tokens[stmt.start + 1]?.value === "def";
    const isDefOrClassHeader =
      isAsyncDefHeader ||
      (first.kind === "ident" && (first.value === "def" || first.value === "class"));
    const isAsyncControlHeader =
      first.kind === "ident" &&
      first.value === "async" &&
      tokens[stmt.start + 1]?.kind === "ident" &&
      (tokens[stmt.start + 1]?.value === "for" || tokens[stmt.start + 1]?.value === "with");
    const isMainGuard = isMainGuardHeader(tokens, stmt.start, stmt.end);
    const matchHeader = classifyMatchHeader(tokens, stmt.start, stmt.end);
    const matchHeaderColon = matchHeader.kind === "none" ? -1 : matchHeader.colonIdx;
    if (matchHeader.kind === "ambiguous") {
      incompleteCoverage = true;
      addUnique(limitations, "setup.py contains an ambiguous match header; static inspection cannot determine full dependency coverage.");
    }
    const caseHeaderColon = findCaseHeaderColon(tokens, stmt.start, stmt.end, matchFrames.at(-1));
    const isOtherControlHeader =
      isAsyncControlHeader ||
      matchHeaderColon !== -1 ||
      caseHeaderColon !== -1 ||
      (!isMainGuard && first.kind === "ident" && PY_CONTROL_HEADERS.has(first.value));

    if (isDefOrClassHeader) {
      defClassIndents.push(first.indent);
      const definedName = tokens[stmt.start + (isAsyncDefHeader ? 2 : 1)];
      if (definedName?.kind === "ident") {
        if (first.indent === 0) {
          shadowBinding(definedName.value);
          unsafeVars.add(definedName.value);
        } else {
          unsafeVars.add(definedName.value);
        }
      }
    } else if (isOtherControlHeader) {
      nonMainControlIndents.push(first.indent);
      if (matchHeaderColon !== -1) {
        matchFrames.push({ matchIndent: first.indent });
      } else if (caseHeaderColon !== -1 && matchFrames.length > 0) {
        matchFrames.at(-1)!.caseIndent = first.indent;
      }
    }

    // Also catch one-liner nested `def` / `async def` / `class` or control headers on a statement line after `:`.
    let nestedDefOnStatement = false;
    let nestedControlOnStatement = false;
    for (let cursor = stmt.start + 1; cursor < stmt.end - 1; cursor += 1) {
      const t = tokens[cursor]!;
      if (t.depth !== 0 || t.kind !== "punct" || t.value !== ":") continue;
      const after = tokens[cursor + 1];
      if (!after || after.kind !== "ident") continue;
      if (after.value === "def" || after.value === "class" || (after.value === "async" && tokens[cursor + 2]?.value === "def")) {
        nestedDefOnStatement = true;
        defClassIndents.push(first.indent);
      } else if (PY_CONTROL_HEADERS.has(after.value) || after.value === "async") {
        nestedControlOnStatement = true;
        nonMainControlIndents.push(first.indent);
      }
    }

    const insideDef = defClassIndents.length > 0 || nestedDefOnStatement;
    const insideUncertainScope = insideDef || nonMainControlIndents.length > 0 || nestedControlOnStatement;

    // 1. Evaluate call sites in statement order BEFORE applying this statement's binding updates.
    for (let index = stmt.start; index < stmt.end; index += 1) {
      const token = tokens[index]!;
      if (token.kind !== "punct" || token.value !== "(") continue;
      const closeCall = findMatchingClose(tokens, index);
      if (closeCall === -1) continue;

      const { verified, setupLike, calleeStart } = classifyCallAt(index);
      if (!verified && !setupLike) continue;

      const argDepth = token.depth + 1;
      const directInstallRequires: Array<{ rhsStart: number; argEnd: number }> = [];
      let callHasKwargsStarStar = false;

      for (let scan = index + 1; scan < closeCall; scan += 1) {
        const cur = tokens[scan]!;
        if (cur.depth === argDepth && cur.value === "**") {
          callHasKwargsStarStar = true;
        }
        if (
          cur.depth === argDepth &&
          cur.kind === "ident" &&
          cur.value === "install_requires" &&
          (tokens[scan - 1]!.value === "(" || tokens[scan - 1]!.value === ",") &&
          tokens[scan - 1]!.depth === (tokens[scan - 1]!.value === "(" ? argDepth - 1 : argDepth) &&
          tokens[scan + 1]?.kind === "punct" &&
          tokens[scan + 1]?.value === "="
        ) {
          let argEnd = closeCall;
          for (let endScan = scan + 2; endScan < closeCall; endScan += 1) {
            const inner = tokens[endScan]!;
            if (inner.depth === argDepth && inner.value === ",") {
              argEnd = endScan;
              break;
            }
          }
          directInstallRequires.push({ rhsStart: scan + 2, argEnd });
        }
      }

      if (!verified) {
        if (directInstallRequires.length > 0 || callHasKwargsStarStar) {
          incompleteCoverage = true;
          addUnique(limitations, "setup.py calls setup() without a statically verified packaging binding at the call site; static inspection cannot determine full dependency coverage.");
        }
        continue;
      }

      if (callHasKwargsStarStar) {
        sawUnpackedKwargs = true;
      }
      const directUnconditional = isDirectUnconditionalCall(
        tokens, stmt.start, stmt.end, calleeStart, index, closeCall, isMainGuard,
      );
      packagingCalls.push({
        openIdx: index,
        closeIdx: closeCall,
        insideDef: insideUncertainScope || isInsideLambdaInStatement(tokens, stmt.start, index),
        unreachable: sawUnconditionalAbort || !directUnconditional,
        directInstallRequires,
      });
    }

    // 2. Apply binding, attribute-rebinding, and variable updates in statement order.
    for (let cursor = stmt.start; cursor < stmt.end - 1; cursor += 1) {
      const t = tokens[cursor]!;
      if (t.kind === "punct" && t.value === ":" && tokens[cursor + 1]?.kind === "punct" && tokens[cursor + 1]?.value === "=" && cursor > stmt.start && tokens[cursor - 1]?.kind === "ident") {
        const walrusName = tokens[cursor - 1]!.value;
        shadowBinding(walrusName);
        unsafeVars.add(walrusName);
      }
    }

    // Detect `mod.setup = ...` at statement depth 0.
    for (let cursor = stmt.start + 1; cursor < stmt.end - 2; cursor += 1) {
      const dot = tokens[cursor]!;
      const attr = tokens[cursor + 1]!;
      const eq = tokens[cursor + 2]!;
      if (dot.depth === 0 && dot.kind === "punct" && dot.value === "." && attr.kind === "ident" && attr.value === "setup" && eq.kind === "punct" && (eq.value === "=" || eq.value === "+=")) {
        packagingModuleAttrTainted = true;
      }
    }

    if (insideDef) continue;

    if (!insideUncertainScope && first.kind === "ident" && first.value === "raise") {
      sawUnconditionalAbort = true;
    }

    if (caseHeaderColon !== -1) {
      for (const captured of extractCaseCaptureNames(tokens, stmt.start, caseHeaderColon)) {
        shadowBinding(captured);
        unsafeVars.add(captured);
      }
    } else if (isOtherControlHeader) {
      for (const bound of extractHeaderBoundNames(tokens, stmt.start, stmt.end)) {
        shadowBinding(bound);
        unsafeVars.add(bound);
      }
    }

    const headerColon = caseHeaderColon !== -1
      ? caseHeaderColon
      : isOtherControlHeader
        ? findHeaderColonIndex(tokens, stmt.start, stmt.end)
        : -1;
    const suiteStart = headerColon !== -1 && headerColon + 1 < stmt.end ? headerColon + 1 : stmt.start;
    const suiteFirst = tokens[suiteStart]!;

    // Detect `del ...` bindings at module level (any indent outside def/class, including one-line suite).
    if (suiteFirst.kind === "ident" && suiteFirst.value === "del") {
      for (let cursor = suiteStart + 1; cursor < stmt.end; cursor += 1) {
        const t = tokens[cursor]!;
        if (t.depth === 0 && t.kind === "ident") {
          const prev = tokens[cursor - 1];
          if (prev?.kind === "punct" && prev.value === "." && t.value === "setup") {
            packagingModuleAttrTainted = true;
          } else if (prev?.value !== ".") {
            shadowBinding(t.value);
            unsafeVars.add(t.value);
          }
        }
      }
      continue;
    }

    if (first.indent === 0 && !insideUncertainScope) {
      if (first.kind === "ident" && first.value === "import") {
        let cursor = stmt.start + 1;
        while (cursor < stmt.end) {
          const mod = readPyDottedName(tokens, cursor, stmt.end);
          if (!mod) break;
          cursor = mod.next;
          let explicitAs = false;
          let bound = mod.name.split(".")[0]!;
          if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "as" && tokens[cursor + 1]?.kind === "ident") {
            explicitAs = true;
            bound = tokens[cursor + 1]!.value;
            cursor += 2;
          }
          if (PACKAGING_SETUP_MODULES.has(mod.name)) {
            if (explicitAs || !mod.name.includes(".")) {
              shadowBinding(bound);
              moduleAliases.set(bound, mod.name);
            } else {
              shadowBinding(mod.name);
              verifiedDottedModules.add(mod.name);
            }
          } else if (explicitAs || !PACKAGING_IMPORT_PARENTS.has(mod.name)) {
            shadowBinding(bound);
            unsafeVars.add(bound);
          }
          if (tokens[cursor]?.value === ",") cursor += 1;
          else break;
        }
        continue;
      }

      if (first.kind === "ident" && first.value === "from") {
        const mod = readPyDottedName(tokens, stmt.start + 1, stmt.end);
        if (mod && tokens[mod.next]?.kind === "ident" && tokens[mod.next]?.value === "import") {
          let cursor = mod.next + 1;
          const limit = tokens[cursor]?.value === "(" ? findMatchingClose(tokens, cursor) : stmt.end;
          if (tokens[cursor]?.value === "(" && limit !== -1) cursor += 1;
          while (cursor < limit) {
            const item = tokens[cursor];
            if (!item || item.value === ",") {
              cursor += 1;
              continue;
            }
            if (item.value === "*") {
              if (PACKAGING_SETUP_MODULES.has(mod.name)) {
                sawWildcardPackagingImport = true;
                incompleteCoverage = true;
                addUnique(limitations, "setup.py uses wildcard import from a packaging module; static inspection cannot determine full dependency coverage.");
              }
              cursor += 1;
              continue;
            }
            if (item.kind !== "ident") {
              cursor += 1;
              continue;
            }
            const importedName = item.value;
            cursor += 1;
            let bound = importedName;
            if (cursor < limit && tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "as" && tokens[cursor + 1]?.kind === "ident") {
              bound = tokens[cursor + 1]!.value;
              cursor += 2;
            }
            if (PACKAGING_SETUP_MODULES.has(mod.name)) {
              if (importedName === "setup") {
                everBoundPackagingAliases.add(bound);
                shadowBinding(bound);
                if (!packagingModuleAttrTainted) {
                  packagingSetupAliases.add(bound);
                }
              } else {
                shadowBinding(bound);
                unsafeVars.add(bound);
              }
            } else if (PACKAGING_IMPORT_PARENTS.has(mod.name) && importedName === "core") {
              shadowBinding(bound);
              moduleAliases.set(bound, `${mod.name}.core`);
            } else {
              shadowBinding(bound);
              unsafeVars.add(bound);
            }
          }
        }
        continue;
      }
    }

    // Track assignments (`=` / `+=`) for shadowing & topLevelVars.
    let lastAssignIdx = -1;
    let assignCount = 0;
    for (let cursor = stmt.start; cursor < stmt.end; cursor += 1) {
      const t = tokens[cursor]!;
      if (t.depth === 0 && t.kind === "punct" && (t.value === "=" || t.value === "+=")) {
        lastAssignIdx = cursor;
        assignCount += 1;
      }
    }

    if (lastAssignIdx !== -1) {
      // Shadow every LHS root ident before the last assignment operator.
      for (let cursor = stmt.start; cursor < lastAssignIdx; cursor += 1) {
        const t = tokens[cursor]!;
        const prev = cursor > stmt.start ? tokens[cursor - 1] : undefined;
        if (t.depth === 0 && t.kind === "ident" && prev?.value !== ".") {
          shadowBinding(t.value);
        }
      }

      const isSimpleTopLevelAssign =
        !insideUncertainScope &&
        first.indent === 0 &&
        first.kind === "ident" &&
        tokens[stmt.start + 1]?.kind === "punct" &&
        tokens[stmt.start + 1]?.value === "=" &&
        assignCount === 1;

      if (isSimpleTopLevelAssign) {
        const varName = first.value;
        if (topLevelVars.has(varName)) {
          const prev = topLevelVars.get(varName)!;
          unsafeVars.add(varName);
          topLevelVars.set(varName, { kind: "dynamic", defStart: prev.defStart, defEnd: stmt.end });
          continue;
        }

        const rhsStart = stmt.start + 2;
        const firstRhs = tokens[rhsStart];
        if (firstRhs && (firstRhs.value === "[" || firstRhs.value === "(")) {
          const seq = parseStaticStringSequence(tokens, rhsStart);
          if (seq.kind === "static" && seq.endIdx + 1 === stmt.end) {
            topLevelVars.set(varName, { kind: "static", items: seq.items, defStart: stmt.start, defEnd: stmt.end });
          } else {
            topLevelVars.set(varName, { kind: "dynamic", defStart: stmt.start, defEnd: stmt.end });
          }
        } else if (rhsStart < stmt.end && tokens.slice(rhsStart, stmt.end).every((item) => item.kind === "string" && item.isStaticString)) {
          topLevelVars.set(varName, {
            kind: "static",
            items: [tokens.slice(rhsStart, stmt.end).map((item) => item.value).join("")],
            defStart: stmt.start,
            defEnd: stmt.end,
          });
        } else {
          topLevelVars.set(varName, { kind: "dynamic", defStart: stmt.start, defEnd: stmt.end });
        }
      } else {
        for (let cursor = stmt.start; cursor < lastAssignIdx; cursor += 1) {
          const t = tokens[cursor]!;
          const prev = cursor > stmt.start ? tokens[cursor - 1] : undefined;
          if (t.depth === 0 && t.kind === "ident" && prev?.value !== ".") {
            unsafeVars.add(t.value);
          }
        }
      }
    } else if (insideUncertainScope || first.indent > 0 || suiteStart > stmt.start) {
      // Any conditional import or loop/with/case-suite import invalidates existing static/module bindings.
      if (suiteFirst.kind === "ident" && (suiteFirst.value === "import" || suiteFirst.value === "from")) {
        for (let cursor = suiteStart + 1; cursor < stmt.end; cursor += 1) {
          const t = tokens[cursor]!;
          const prev = tokens[cursor - 1];
          if (t.kind === "ident" && prev?.value !== ".") {
            shadowBinding(t.value);
            unsafeVars.add(t.value);
          }
        }
      }
    }
  }

  const allowedVarRhsIndices = new Set<number>();
  for (const call of packagingCalls) {
    if (call.insideDef || call.unreachable) continue;
    for (const arg of call.directInstallRequires) {
      if (arg.argEnd - arg.rhsStart === 1 && tokens[arg.rhsStart]?.kind === "ident") {
        allowedVarRhsIndices.add(arg.rhsStart);
      }
    }
  }

  const hasSafeStaticVar = (varName: string, callOpenIdx: number): StaticVarValue & { kind: "static" } | undefined => {
    if (hasFStringExpr || hasDynamicExec || globalMutatedNames.has(varName) || unsafeVars.has(varName)) {
      return undefined;
    }
    const resolved = topLevelVars.get(varName);
    if (!resolved || resolved.kind !== "static") return undefined;
    if (resolved.defEnd > callOpenIdx) return undefined;
    for (let idx = 0; idx < tokens.length; idx += 1) {
      const t = tokens[idx]!;
      if (t.kind !== "ident" || t.value !== varName) continue;
      if (idx === resolved.defStart || allowedVarRhsIndices.has(idx) || isPyKeywordArgName(tokens, idx)) {
        continue;
      }
      return undefined;
    }
    return resolved;
  };

  for (const call of packagingCalls) {
    if (call.insideDef) {
      incompleteCoverage = true;
      addUnique(limitations, "setup.py invokes packaging setup() inside a function, class, or conditional block; static inspection cannot determine full dependency coverage.");
      continue;
    }
    if (call.unreachable) {
      incompleteCoverage = true;
      addUnique(limitations, "setup.py invokes packaging setup() in an unreachable or non-direct expression; static inspection cannot determine full dependency coverage.");
    }
    const emitItems = call.unreachable ? () => {} : pushStaticItems;
    for (const { rhsStart, argEnd } of call.directInstallRequires) {
      foundInstallRequires = true;
      const rhsCount = argEnd - rhsStart;
      const firstRhs = tokens[rhsStart];
      if (rhsCount > 0 && firstRhs && (firstRhs.value === "[" || firstRhs.value === "(")) {
        const seq = parseStaticStringSequence(tokens, rhsStart);
        if (seq.kind === "static" && seq.endIdx + 1 === argEnd) {
          emitItems(seq.items);
        } else {
          incompleteCoverage = true;
          addUnique(limitations, "setup.py uses a dynamic install_requires expression; static inspection cannot determine full dependency coverage.");
        }
      } else if (rhsCount > 0 && tokens.slice(rhsStart, argEnd).every((item) => item.kind === "string" && item.isStaticString)) {
        emitItems([tokens.slice(rhsStart, argEnd).map((item) => item.value).join("")]);
      } else if (rhsCount === 1 && firstRhs?.kind === "ident") {
        const resolved = call.unreachable ? undefined : hasSafeStaticVar(firstRhs.value, call.openIdx);
        if (resolved) {
          emitItems(resolved.items);
        } else {
          incompleteCoverage = true;
          addUnique(limitations, "setup.py uses a dynamic install_requires expression; static inspection cannot determine full dependency coverage.");
        }
      } else {
        incompleteCoverage = true;
        addUnique(limitations, "setup.py uses a dynamic install_requires expression; static inspection cannot determine full dependency coverage.");
      }
    }
  }

  if (!foundInstallRequires && sawUnpackedKwargs) {
    incompleteCoverage = true;
    addUnique(limitations, "setup.py passes unpacked keyword arguments to setup(); static inspection cannot determine full dependency coverage.");
  }

  return { format: "setup_py", parseable: true, entries, limitations, incompleteCoverage };
}

function parseRDescription(excerpt: string): ParsedDependencyManifest {
  const entries: ParsedDependencyEntry[] = [];
  const limitations: string[] = [];
  const fields: Array<{ key: string; value: string }> = [];

  for (const rawLine of excerpt.split(/\r?\n/)) {
    if (/^\s*$/.test(rawLine)) continue;
    if (/^[ \t]+/.test(rawLine)) {
      const current = fields.at(-1);
      if (!current) {
        limitations.push("DESCRIPTION excerpt was not valid Debian Control File format.");
        return { format: "r_description", parseable: false, entries, limitations, incompleteCoverage: true };
      }
      current.value = current.value ? `${current.value} ${rawLine.trim()}` : rawLine.trim();
      continue;
    }
    const match = rawLine.match(/^([^\s:]+)\s*:\s*(.*)$/);
    if (!match) {
      limitations.push("DESCRIPTION excerpt was not valid Debian Control File format.");
      return { format: "r_description", parseable: false, entries, limitations, incompleteCoverage: true };
    }
    fields.push({ key: match[1]!, value: match[2]!.trim() });
  }

  if (fields.length === 0) {
    limitations.push("DESCRIPTION excerpt was not valid Debian Control File format.");
    return { format: "r_description", parseable: false, entries, limitations, incompleteCoverage: true };
  }

  let incompleteCoverage = false;
  for (const field of fields) {
    const canonicalSection = R_DEPENDENCY_FIELDS[field.key.toLowerCase()];
    if (!canonicalSection) continue;
    for (const chunk of field.value.split(",")) {
      const trimmed = chunk.trim();
      if (!trimmed) continue;
      const entry = trimmed.match(/^([A-Za-z][A-Za-z0-9._-]*)(?:\s*\(\s*([^)]*?)\s*\))?$/);
      if (!entry) {
        incompleteCoverage = true;
        addUnique(limitations, "DESCRIPTION includes a dependency entry outside the supported narrow format.");
        continue;
      }
      entries.push({
        name: entry[1]!,
        constraint: (entry[2] ?? "").trim().replace(/\s+/g, " "),
        section: canonicalSection,
      });
    }
  }

  return { format: "r_description", parseable: true, entries, limitations, incompleteCoverage };
}
