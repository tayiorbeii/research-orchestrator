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
): string[] {
  if (maxPaths <= 0) return [];
  const uniquePaths = [...new Set(treePaths)];
  const recognized: Array<{ path: string; format: DependencyManifestFormat; ecosystem: DependencyEcosystem }> = [];
  for (const path of uniquePaths) {
    const format = detectManifestFormat(path);
    if (!format) continue;
    recognized.push({ path, format, ecosystem: manifestEcosystem(format) });
  }
  if (recognized.length === 0) return [];

  const ecosystemMatches = ecosystems.length > 0
    ? recognized.filter((item) => ecosystems.includes(item.ecosystem))
    : [];
  const pool = ecosystemMatches.length > 0 ? ecosystemMatches : recognized;

  const depth = (path: string) => normalizeSlashes(path).replace(/^\.\//, "").split("/").length - 1;
  const isCanonicalRequirements = (path: string) =>
    normalizeSlashes(path).split("/").at(-1)?.toLowerCase() === "requirements.txt";

  pool.sort((left, right) => {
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

  return pool.slice(0, maxPaths).map((item) => item.path);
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

function parsePep508Requirement(raw: string): { name: string; constraint: string } | undefined {
  const withoutMarker = stripEnvironmentMarker(raw).trim();
  if (!withoutMarker) return undefined;
  const match = withoutMarker.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\s*\[\s*[A-Za-z0-9_.,\s-]*\s*\])?\s*(.*)$/);
  if (!match) return undefined;
  const name = match[1]!;
  let constraint = match[2]!.trim();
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

function isPlainRecord(value: unknown): value is TomlObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function createTomlObject(): TomlObject {
  return Object.create(null) as TomlObject;
}

class TomlSyntaxError extends Error {}

class TomlParser {
  private pos = 0;

  constructor(private readonly src: string) {}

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
  }

  private parseInlineTable(): TomlObject {
    this.pos += 1;
    const obj = createTomlObject();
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
      return raw;
    }
    if (/^\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)) return raw;
    throw new TomlSyntaxError(`Invalid TOML scalar: ${raw}`);
  }

  private resolveParent(root: TomlObject, path: string[]): TomlObject {
    let curr: TomlObject = root;
    for (let index = 0; index < path.length - 1; index += 1) {
      const seg = path[index]!;
      const existing = Object.prototype.hasOwnProperty.call(curr, seg) ? curr[seg] : undefined;
      if (existing === undefined) {
        const next = createTomlObject();
        curr[seg] = next;
        curr = next;
      } else if (Array.isArray(existing) && existing.length > 0 && isPlainRecord(existing[existing.length - 1])) {
        curr = existing[existing.length - 1] as TomlObject;
      } else if (isPlainRecord(existing)) {
        curr = existing;
      } else {
        throw new TomlSyntaxError(`TOML path conflict at ${seg}`);
      }
    }
    return curr;
  }

  private ensureTable(root: TomlObject, path: string[]): TomlObject {
    const parent = this.resolveParent(root, path);
    const leaf = path[path.length - 1]!;
    const existing = Object.prototype.hasOwnProperty.call(parent, leaf) ? parent[leaf] : undefined;
    if (existing === undefined) {
      const created = createTomlObject();
      parent[leaf] = created;
      return created;
    }
    if (isPlainRecord(existing)) return existing;
    throw new TomlSyntaxError(`TOML table conflict at ${leaf}`);
  }

  private ensureArrayTable(root: TomlObject, path: string[]): TomlObject {
    const parent = this.resolveParent(root, path);
    const leaf = path[path.length - 1]!;
    const existing = Object.prototype.hasOwnProperty.call(parent, leaf) ? parent[leaf] : undefined;
    let list: unknown[];
    if (existing === undefined) {
      list = [];
      parent[leaf] = list;
    } else if (Array.isArray(existing)) {
      list = existing;
    } else {
      throw new TomlSyntaxError(`TOML array-of-tables conflict at ${leaf}`);
    }
    const created = createTomlObject();
    list.push(created);
    return created;
  }

  private assignKeyPath(target: TomlObject, path: string[], value: unknown): void {
    const parent = this.resolveParent(target, path);
    const leaf = path[path.length - 1]!;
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
  allowIncludeGroup = false,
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
    } else if (allowIncludeGroup && isPlainRecord(item) && typeof item["include-group"] === "string") {
      continue;
    } else {
      incomplete = true;
      addUnique(limitations, `pyproject.toml includes a non-string dependency entry in [${section}].`);
    }
  }
  return incomplete;
}

function extractSpecTableEntries(
  table: TomlObject,
  section: string,
  entries: ParsedDependencyEntry[],
  limitations: string[],
  prefix = "",
): boolean {
  let incomplete = false;
  for (const [key, value] of Object.entries(table)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      entries.push({ name, constraint: value.trim(), section });
    } else if (Array.isArray(value)) {
      let pushed = false;
      for (const element of value) {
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
        if (extractSpecTableEntries(value, section, entries, limitations, name)) {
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
    for (const [group, list] of Object.entries(depGroups)) {
      if (extractPep508List(list, `dependency-groups.${group}`, entries, limitations, true)) {
        incompleteCoverage = true;
      }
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
  for (const section of ["packages", "dev-packages"] as const) {
    const table = getTomlPath(root, section);
    if (isPlainRecord(table)) {
      if (extractSpecTableEntries(table, section, entries, limitations)) {
        incompleteCoverage = true;
      }
    }
  }
  return { format: "pipfile", parseable: true, entries, limitations, incompleteCoverage };
}

function parseSetupCfg(excerpt: string): ParsedDependencyManifest {
  const entries: ParsedDependencyEntry[] = [];
  const limitations: string[] = [];
  const sections = Object.create(null) as Record<string, Record<string, string[]>>;

  let currentSection: string | undefined;
  let currentKey: string | undefined;
  let currentValues: string[] = [];

  const flushKey = () => {
    if (currentSection !== undefined && currentKey !== undefined) {
      const table = sections[currentSection] ?? (sections[currentSection] = Object.create(null) as Record<string, string[]>);
      table[currentKey] = currentValues;
    }
    currentKey = undefined;
    currentValues = [];
  };

  for (const rawLine of excerpt.split(/\r?\n/)) {
    if (/^\s*$/.test(rawLine) || /^\s*[#;]/.test(rawLine)) continue;
    if (/^[ \t]+/.test(rawLine)) {
      if (currentSection === undefined || currentKey === undefined) {
        limitations.push("setup.cfg excerpt was not complete valid INI syntax.");
        return { format: "setup_cfg", parseable: false, entries, limitations, incompleteCoverage: true };
      }
      const cleaned = rawLine.replace(/\s+#.*$/, "").trim();
      if (cleaned) currentValues.push(cleaned);
      continue;
    }
    if (rawLine.startsWith("[")) {
      const header = rawLine.match(/^\[([^\]\r\n]+)\]\s*(?:[#;].*)?$/);
      if (!header) {
        limitations.push("setup.cfg excerpt was not complete valid INI syntax.");
        return { format: "setup_cfg", parseable: false, entries, limitations, incompleteCoverage: true };
      }
      flushKey();
      currentSection = header[1]!.trim().toLowerCase();
      continue;
    }
    const kv = rawLine.match(/^([^=:\s][^=:]*?)\s*([=:])\s*(.*)$/);
    if (!kv || currentSection === undefined) {
      limitations.push("setup.cfg excerpt was not complete valid INI syntax.");
      return { format: "setup_cfg", parseable: false, entries, limitations, incompleteCoverage: true };
    }
    flushKey();
    currentKey = kv[1]!.trim().toLowerCase();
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
  isStaticString?: boolean;
}

type StaticVarValue =
  | { kind: "static"; items: string[] }
  | { kind: "dynamic" };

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

function tokenizePython(src: string): PyToken[] | undefined {
  const tokens: PyToken[] = [];
  const bracketStack: string[] = [];
  let pos = 0;
  let atLineStart = true;

  while (pos < src.length) {
    const ch = src[pos]!;
    if (ch === " " || ch === "\t") {
      pos += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      pos += 1;
      atLineStart = bracketStack.length === 0;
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
    atLineStart = false;

    const strMatch = src.slice(pos).match(/^([rRuUbBfF]{0,2})("""|'''|"|')/);
    if (strMatch) {
      const prefix = strMatch[1]!;
      const quote = strMatch[2]!;
      const isTriple = quote.length === 3;
      const isRaw = /r/i.test(prefix);
      const isStaticString = !/f/i.test(prefix) && !/b/i.test(prefix);
      pos += prefix.length + quote.length;
      const bodyStart = pos;
      let closed = false;
      while (pos < src.length) {
        if (isTriple) {
          if (src.startsWith(quote, pos)) {
            const body = src.slice(bodyStart, pos);
            pos += 3;
            tokens.push({
              kind: "string",
              value: decodePythonStringBody(body, isRaw),
              depth: bracketStack.length,
              lineStart,
              isStaticString,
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
              isStaticString,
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

    if (/[A-Za-z_]/.test(ch)) {
      const match = src.slice(pos).match(/^[A-Za-z_][A-Za-z0-9_]*/)!;
      tokens.push({ kind: "ident", value: match[0], depth: bracketStack.length, lineStart });
      pos += match[0].length;
      continue;
    }

    if (ch === "(" || ch === "[" || ch === "{") {
      const depth = bracketStack.length;
      bracketStack.push(CLOSING_BRACKET[ch]!);
      tokens.push({ kind: "punct", value: ch, depth, lineStart });
      pos += 1;
      continue;
    }

    if (ch === ")" || ch === "]" || ch === "}") {
      const expected = bracketStack.pop();
      if (expected !== ch) return undefined;
      tokens.push({ kind: "punct", value: ch, depth: bracketStack.length, lineStart });
      pos += 1;
      continue;
    }

    const twoChar = src.slice(pos, pos + 2);
    if (twoChar === "==" || twoChar === "!=" || twoChar === "<=" || twoChar === ">=" || twoChar === "+=" || twoChar === "**") {
      tokens.push({ kind: "punct", value: twoChar, depth: bracketStack.length, lineStart });
      pos += 2;
      continue;
    }

    if (",=:;.+*".includes(ch)) {
      tokens.push({ kind: "punct", value: ch, depth: bracketStack.length, lineStart });
      pos += 1;
      if (ch === ";" && bracketStack.length === 0) atLineStart = true;
      continue;
    }

    tokens.push({ kind: "other", value: ch, depth: bracketStack.length, lineStart });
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

function parseSetupPy(excerpt: string): ParsedDependencyManifest {
  const entries: ParsedDependencyEntry[] = [];
  const limitations: string[] = [];
  const tokens = tokenizePython(excerpt);
  if (!tokens) {
    limitations.push("setup.py excerpt was not complete valid Python syntax.");
    return { format: "setup_py", parseable: false, entries, limitations, incompleteCoverage: true };
  }

  const topLevelVars = new Map<string, StaticVarValue>();
  const mutatedVars = new Set<string>();

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.depth !== 0) continue;

    if (
      token.kind === "ident" &&
      tokens[index + 1]?.kind === "punct" &&
      tokens[index + 1]?.value === "+="
    ) {
      mutatedVars.add(token.value);
      continue;
    }

    if (
      token.kind === "ident" &&
      tokens[index + 1]?.value === "." &&
      tokens[index + 2]?.kind === "ident" &&
      ["append", "extend", "insert", "clear", "pop"].includes(tokens[index + 2]!.value) &&
      tokens[index + 3]?.value === "("
    ) {
      mutatedVars.add(token.value);
      continue;
    }

    if (
      token.lineStart &&
      token.kind === "ident" &&
      tokens[index + 1]?.kind === "punct" &&
      tokens[index + 1]?.value === "="
    ) {
      const varName = token.value;
      if (topLevelVars.has(varName)) {
        mutatedVars.add(varName);
        topLevelVars.set(varName, { kind: "dynamic" });
        continue;
      }

      let stmtEnd = tokens.length;
      for (let scan = index + 2; scan < tokens.length; scan += 1) {
        if (tokens[scan]!.depth === 0 && (tokens[scan]!.lineStart || tokens[scan]!.value === ";")) {
          stmtEnd = scan;
          break;
        }
      }

      const rhsStart = index + 2;
      const firstRhs = tokens[rhsStart];
      if (firstRhs && (firstRhs.value === "[" || firstRhs.value === "(")) {
        const seq = parseStaticStringSequence(tokens, rhsStart);
        if (seq.kind === "static" && seq.endIdx + 1 === stmtEnd) {
          topLevelVars.set(varName, { kind: "static", items: seq.items });
        } else {
          topLevelVars.set(varName, { kind: "dynamic" });
        }
      } else if (rhsStart < stmtEnd && tokens.slice(rhsStart, stmtEnd).every((item) => item.kind === "string" && item.isStaticString)) {
        topLevelVars.set(varName, {
          kind: "static",
          items: [tokens.slice(rhsStart, stmtEnd).map((item) => item.value).join("")],
        });
      } else {
        topLevelVars.set(varName, { kind: "dynamic" });
      }
    }
  }

  let incompleteCoverage = false;
  let foundInstallRequires = false;
  let sawUnpackedKwargs = false;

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

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === "punct" && token.value === "(" && index > 0 && tokens[index - 1]?.kind === "ident" && tokens[index - 1]?.value === "setup") {
      const closeCall = findMatchingClose(tokens, index);
      const argDepth = token.depth + 1;
      for (let scan = index + 1; scan < closeCall; scan += 1) {
        if (tokens[scan]!.depth === argDepth && tokens[scan]!.value === "**") {
          sawUnpackedKwargs = true;
        }
      }
    }

    if (
      token.depth >= 1 &&
      token.kind === "ident" &&
      token.value === "install_requires" &&
      index > 0 &&
      (tokens[index - 1]!.value === "(" || tokens[index - 1]!.value === ",") &&
      tokens[index - 1]!.depth === (tokens[index - 1]!.value === "(" ? token.depth - 1 : token.depth) &&
      tokens[index + 1]?.kind === "punct" &&
      tokens[index + 1]?.value === "="
    ) {
      foundInstallRequires = true;
      const argDepth = token.depth;
      let argEnd = tokens.length;
      for (let scan = index + 2; scan < tokens.length; scan += 1) {
        const cur = tokens[scan]!;
        if ((cur.depth === argDepth && cur.value === ",") || (cur.depth === argDepth - 1 && cur.value === ")")) {
          argEnd = scan;
          break;
        }
      }

      const rhsStart = index + 2;
      const rhsCount = argEnd - rhsStart;
      const firstRhs = tokens[rhsStart];
      if (rhsCount > 0 && firstRhs && (firstRhs.value === "[" || firstRhs.value === "(")) {
        const seq = parseStaticStringSequence(tokens, rhsStart);
        if (seq.kind === "static" && seq.endIdx + 1 === argEnd) {
          pushStaticItems(seq.items);
        } else {
          incompleteCoverage = true;
          addUnique(limitations, "setup.py uses a dynamic install_requires expression; static inspection cannot determine full dependency coverage.");
        }
      } else if (rhsCount > 0 && tokens.slice(rhsStart, argEnd).every((item) => item.kind === "string" && item.isStaticString)) {
        pushStaticItems([tokens.slice(rhsStart, argEnd).map((item) => item.value).join("")]);
      } else if (rhsCount === 1 && firstRhs?.kind === "ident") {
        const resolved = !mutatedVars.has(firstRhs.value) ? topLevelVars.get(firstRhs.value) : undefined;
        if (resolved?.kind === "static") {
          pushStaticItems(resolved.items);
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
