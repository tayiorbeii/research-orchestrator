import { Schema } from "effect";
import type { CodeSearchScope } from "../../schemas/searchProbe.js";
import { SearchCodeReceiptSchema, type ProbeOutcome, type SearchCodeReceipt } from "../../schemas/searchProbeV2.js";
import { ResearchError } from "../errors.js";

const receiptsByResult = new WeakMap<readonly unknown[], ReadonlyMap<string, SearchCodeReceipt>>();

export function attachSearchReceipts<T>(rows: T[], receipts: ReadonlyMap<string, SearchCodeReceipt>): T[] {
  receiptsByResult.set(rows, receipts);
  return rows;
}

export function searchReceipt(rows: readonly unknown[], probeId: string): SearchCodeReceipt | undefined {
  return receiptsByResult.get(rows)?.get(probeId);
}

export function canCacheCodeSearch(rows: readonly unknown[]): boolean {
  return [...(receiptsByResult.get(rows)?.values() ?? [])].every(
    (receipt) => receipt.complete !== false && !receipt.visibilityLimited,
  );
}

export function encodeCodeSearch<T>(rows: T[], receiptsFrom: readonly unknown[], probeIds: readonly string[]): unknown {
  const receipts = probeIds.map((id) => searchReceipt(receiptsFrom, id) ?? null);
  return receipts.some(Boolean) ? { version: 1, rows, receipts } : rows;
}

const decodeReceipt = Schema.decodeUnknownOption(SearchCodeReceiptSchema);

export function decodeCodeSearch<T>(value: unknown, probeIds: readonly string[]): T[] | undefined {
  const payload = Array.isArray(value) ? { rows: value } : value;
  if (!payload || typeof payload !== "object" || !("rows" in payload) || !Array.isArray(payload.rows)
    || !payload.rows.every((row) => row && typeof row.repo === "string" && typeof row.path === "string")) return undefined;
  const rows = payload.rows as T[];
  if (Array.isArray(value)) return rows;
  if (!("version" in payload) || payload.version !== 1 || !("receipts" in payload) ||
    !Array.isArray(payload.receipts) || payload.receipts.length !== probeIds.length) return undefined;
  const receipts = new Map<string, SearchCodeReceipt>();
  for (const [index, receipt] of payload.receipts.entries()) {
    if (receipt === null) continue;
    const decoded = decodeReceipt(receipt);
    if (decoded._tag === "None") return undefined;
    receipts.set(probeIds[index]!, decoded.value);
  }
  return attachSearchReceipts(rows, receipts);
}

export function cachedSearchReceipt(previous: SearchCodeReceipt | undefined, count: number, revalidated = false): SearchCodeReceipt {
  const { httpStatus, requestCount: _requests, ...prior }: Partial<SearchCodeReceipt> = previous ?? {};
  const sourceHttpStatus = prior.sourceHttpStatus ?? (httpStatus === 304 ? undefined : httpStatus);
  return {
    ...prior,
    ...(sourceHttpStatus !== undefined ? { sourceHttpStatus } : {}),
    cache: revalidated ? "revalidated" : "fresh",
    requestCount: revalidated ? 1 : 0,
    ...(revalidated ? { httpStatus: 304 } : {}),
    publicLeadCount: count,
  };
}

export const safeSearchCount = (count: unknown): count is number =>
  typeof count === "number" && Number.isSafeInteger(count) && count >= 0;

export const safeSearchStatus = (status: unknown): status is number =>
  safeSearchCount(status) && status >= 100 && status <= 599;

export class MalformedCodeSearchResponse extends ResearchError {
  constructor(readonly httpStatus: number) {
    super("incomplete_results", "GitHub returned a malformed code-search response.");
    this.name = "MalformedCodeSearchResponse";
  }
}

export function codeSearchPresentation(receipt: SearchCodeReceipt | undefined, count: number, truncated = false):
Pick<ProbeOutcome, "resultClass" | "basis" | "truncated"> {
  if (receipt?.complete === false || truncated) return {
    resultClass: "pagination_limit", basis: `Search results are incomplete (${count} lead(s) returned).`, truncated: true,
  };
  if (receipt?.visibilityLimited) return {
    resultClass: "visibility_limited", basis: `Search visibility was limited (${count} public lead(s)).`,
  };
  if (count > 0) return { resultClass: "relevant_leads", basis: `Provider returned ${count} lead(s).` };
  if (receipt?.exactMismatch) return { resultClass: "scoped_mismatch", basis: "No result matched the exact requested file path." };
  return { resultClass: "empty", basis: receipt?.complete === true
    ? "The complete code-search response returned zero items."
    : "Provider returned zero leads. Response completeness is unknown." };
}

export function restrictSearchReceipt(receipt: SearchCodeReceipt, count: number): SearchCodeReceipt {
  const { rawCount: _raw, totalCount: _total, exactMismatch: _mismatch, ...safe } = receipt;
  return { ...safe, publicLeadCount: count, visibilityLimited: true };
}

export function renderCodeSearchScope(scope: CodeSearchScope): string {
  return [scope.text, ...scope.qualifiers.map(({ name, value }) => `${name}:${value.includes(" ") ? JSON.stringify(value) : value}`)].join(" ");
}

const requestFailures = new WeakMap<Error, SearchCodeReceipt>();

export function markCodeSearchFailure<T extends Error>(
  error: T, status: number, timing?: { resetsAt?: number; retryAfterMs?: number },
): T {
  requestFailures.set(error, {
    requestCount: 1,
    ...(safeSearchStatus(status) ? { httpStatus: status } : {}),
    ...(safeSearchCount(timing?.resetsAt) ? { resetsAt: timing.resetsAt } : {}),
    ...(safeSearchCount(timing?.retryAfterMs) ? { retryAfterMs: timing.retryAfterMs } : {}),
  });
  return error;
}

export function codeSearchFailureReceipt(error: unknown): SearchCodeReceipt | undefined {
  if (error instanceof MalformedCodeSearchResponse) return { requestCount: 1, ...(safeSearchStatus(error.httpStatus) ? { httpStatus: error.httpStatus } : {}) };
  return error instanceof Error ? requestFailures.get(error) : undefined;
}

export function projectSearchOutcome(
  outcome: ProbeOutcome, resultIds: string[], redactBasis = false,
): ProbeOutcome {
  const withheld = resultIds.length !== outcome.resultIds.length;
  const receipt = outcome.searchReceipt;
  let projected = outcome;
  if (receipt?.visibilityLimited || withheld && receipt) {
    projected = { ...outcome, searchReceipt: restrictSearchReceipt(receipt, resultIds.length) };
  } else if (receipt?.totalCount !== undefined && receipt.totalCount !== receipt.rawCount) {
    const { totalCount: _total, ...safe } = receipt;
    projected = { ...outcome, searchReceipt: safe };
  }
  if (!withheld) {
    if (!redactBasis) return projected;
    const { basis: _basis, ...safe } = projected;
    return projected.status === "succeeded"
      ? { ...safe, basis: codeSearchPresentation(projected.searchReceipt, resultIds.length, projected.truncated).basis }
      : safe;
  }
  if (projected.status !== "succeeded") return { ...projected, resultIds };
  return {
    ...projected, resultIds,
    ...codeSearchPresentation(
      projected.searchReceipt ?? { requestCount: 1, visibilityLimited: true },
      resultIds.length, projected.truncated || projected.resultClass === "pagination_limit",
    ),
  };
}
