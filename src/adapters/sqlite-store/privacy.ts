import { createHash } from "node:crypto";
import { redactObject, redactSecrets } from "../../core/redact.js";

const REDACTED = "[REDACTED]";
const SECRET_FIELD = /authorization|cookie|token|secret|password|passwd|private[_-]?key|api[_-]?key|access[_-]?key/i;
const AUTH_HEADER = /\b((?:proxy[-_])?authorization|(?:set[-_])?cookie)["']?\s*[:=][^\r\n]*/gi;
const USER_INFO = /(https?:\/\/)[^/@\s]+@/gi;

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function hashAuthScope(scope: string): string {
  return `sha256:${sha256(scope)}`;
}

export function isImmutableSha(sha: string | undefined): sha is string {
  return sha !== undefined && /^[a-f0-9]{40}$/i.test(sha);
}

export function redactCacheText(value: string): string {
  return redactSecrets(value.replace(AUTH_HEADER, `$1: ${REDACTED}`).replace(USER_INFO, "$1"));
}

function orderedJson(value: unknown): string {
  return JSON.stringify(value, (_, child: unknown) => {
    if (child === null || typeof child !== "object" || Array.isArray(child)) return child;
    const record = child as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  });
}

export function hashSearchCacheKey(parts: unknown): string {
  return `sha256:${sha256(orderedJson(parts) ?? "undefined")}`;
}

export function isHashedCacheKey(key: string): boolean {
  return /^(?:sha256:)?[a-f0-9]{64}$/.test(key);
}

export function searchQueryRedactor(rawQueries: readonly string[]): (text: string, field?: string) => string {
  const queryForms = new Set<string>();
  const phrases = new Set<string>();
  const addCandidate = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    const encoded = new URLSearchParams({ q: trimmed }).toString().slice(2);
    for (const form of [trimmed, encoded, encoded.replaceAll("+", "%20")]) {
      queryForms.add(form);
      if (/\s/.test(trimmed)) phrases.add(form);
    }
  };
  for (const query of rawQueries) {
    if (!query) continue;
    addCandidate(query);
    for (const quoted of query.matchAll(/"([^"]{3,})"/g)) {
      if (quoted[1]) addCandidate(quoted[1]);
    }
    const stripped = query
      .replace(/\b(?:repo|org|user|language|path|filename|extension|is|in|type|state):(?:"[^"]*"|\S+)/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (stripped.length >= 3 && stripped !== query) addCandidate(stripped);
  }
  const queries = [...queryForms].sort((a, b) => b.length - a.length);
  return (text, field) => {
    // Stable identifiers often contain an ordinary search term as part of a name.
    const identifier = field !== undefined && /^(repo|path|probeId|branch)$/.test(field);
    if (identifier && queryForms.has(text)) return REDACTED;
    return redactCacheText(queries.reduce((out, query) => identifier && !phrases.has(query)
      ? out : out.replaceAll(query, REDACTED), text));
  };
}

export function cacheJson(value: unknown, scrubText: (text: string, field?: string) => string = redactCacheText, search = false): string {
  return JSON.stringify(redactObject(JSON.parse(JSON.stringify(value ?? null, (key, child: unknown) => {
    if (SECRET_FIELD.test(key)) return REDACTED;
    if (search && /^(?:raw_?|search_?)?query(?:_?string)?$/i.test(key)) return REDACTED;
    if (typeof child === "string") return scrubText(child, key);
    if (Array.isArray(child) && child.length === 2 && typeof child[0] === "string" && SECRET_FIELD.test(child[0])) {
      return [redactCacheText(child[0]), REDACTED];
    }
    if (child === null || typeof child !== "object" || Array.isArray(child)) return child;
    return Object.fromEntries(Object.entries(child).map(([field, fieldValue]) => [redactCacheText(field), fieldValue]));
  }))));
}
