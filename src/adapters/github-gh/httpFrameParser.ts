const HEADER_NAMES = [
  "etag", "last-modified", "link", "retry-after", "x-ratelimit-limit", "x-ratelimit-remaining",
  "x-ratelimit-used", "x-ratelimit-reset", "x-ratelimit-resource", "content-type", "content-length", "location",
] as const;
type HeaderName = typeof HEADER_NAMES[number];
const ALLOWED_HEADERS = new Set<string>(HEADER_NAMES);
const MAX_HEADER_BYTES = 64 * 1024;
const CRLF_SEPARATOR = Buffer.from("\r\n\r\n");
const LF_SEPARATOR = Buffer.from("\n\n");
const HTTP_PREFIX = Buffer.from("HTTP/");

export interface HttpFrame {
  status: number;
  statusText: string;
  headers: Partial<Record<HeaderName, string>>;
  body: Buffer;
}

export function parseHttpFrame(stdout: Buffer): HttpFrame {
  let offset = 0;
  while (offset < stdout.length) {
    const candidate = stdout.subarray(offset, offset + MAX_HEADER_BYTES);
    const crlf = candidate.indexOf(CRLF_SEPARATOR);
    const lf = candidate.indexOf(LF_SEPARATOR);
    const useCrlf = crlf !== -1 && (lf === -1 || crlf < lf);
    const headerEnd = useCrlf ? crlf : lf;
    if (headerEnd < 0) break;
    const [statusLine, ...headerLines] = candidate.subarray(0, headerEnd).toString("latin1").split(/\r?\n/);
    const match = /^HTTP\/\d+(?:\.\d+)? (\d{3})(?: ([^\r\n]*))?$/.exec(statusLine ?? "");
    if (!match) break;
    const status = Number(match[1]);
    const headers: HttpFrame["headers"] = {};
    for (const line of headerLines) {
      const delimiter = line.indexOf(":");
      if (delimiter < 0) continue;
      const name = line.slice(0, delimiter).trim().toLowerCase();
      if (ALLOWED_HEADERS.has(name)) {
        const key = name as HeaderName;
        const value = line.slice(delimiter + 1).trim();
        headers[key] = key === "link" && headers.link ? `${headers.link}, ${value}` : value;
      }
    }

    offset += headerEnd + (useCrlf ? CRLF_SEPARATOR.length : LF_SEPARATOR.length);
    const body = stdout.subarray(offset);
    const redirect = status >= 300 && status < 400 && status !== 304;
    if (status >= 100 && status < 200 || redirect && body.subarray(0, HTTP_PREFIX.length).equals(HTTP_PREFIX)) continue;
    return { status, statusText: match[2] ?? "", headers, body };
  }
  throw new Error("gh returned an invalid HTTP response frame.");
}

export function isJsonContentType(contentType?: string): boolean {
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json") && mediaType !== "application/vnd.github.raw+json";
}

export function decodeHttpBody(frame: HttpFrame): unknown {
  if (frame.status === 304 || frame.body.length === 0) return undefined;
  const contentType = frame.headers["content-type"];
  if (isJsonContentType(contentType)) return JSON.parse(frame.body.toString("utf8"));
  if (contentType?.split(";", 1)[0]?.trim().toLowerCase() === "application/vnd.github.sha") {
    return frame.body.toString("utf8").trim();
  }
  return frame.body;
}
