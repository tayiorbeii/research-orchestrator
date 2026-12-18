import type {
  CapabilityResult,
  ExplainInput,
  ExplainOutput,
  RepoExplainer,
  RepoRef,
} from "./EvidenceProvider.js";
import { providerNotConfigured, ResearchError } from "../core/errors.js";

export type DeepWikiVisibility = "public" | "private" | "internal" | "unknown";
export type DeepWikiRepoRef = RepoRef & { visibility?: DeepWikiVisibility; private?: boolean };

export interface DeepWikiFreshness {
  lastIndexedAt?: string;
  indexedCommit?: string;
}

export interface DeepWikiExplainerConfig {
  /**
   * Injected question function bridging to DeepWiki (e.g. an MCP deepwiki
   * server's ask_question tool). Without it the explainer reports
   * unavailable and callers must use the exact-evidence GitHub fallback.
   */
  askQuestion?: (repo: string, question: string) => Promise<string>;
  /**
   * Optional freshness bridge returning DeepWiki index metadata for a repo
   * (lastIndexedAt / indexedCommit). When absent, the HTTP `last-modified`
   * header from the reachability probe is used as a best-effort proxy.
   */
  getFreshness?: (repo: string) => Promise<DeepWikiFreshness>;
  /** Opt in explicitly before sending private repository names or questions to DeepWiki. */
  allowPrivate?: boolean;
  /** Resolve visibility when RepoRef omits public/private metadata. */
  getVisibility?: (repo: RepoRef) => DeepWikiVisibility | Promise<DeepWikiVisibility>;
  /** Freshness window; stale pages trigger fallback (docs/05_deepwiki_adapter.md). */
  maxAgeDays?: number;
  fetchImpl?: typeof fetch;
  /** Injectable clock for deterministic staleness tests. */
  now?: () => Date;
}

const NOT_CONFIGURED_HINT =
  "Inject an askQuestion bridge (e.g. a DeepWiki MCP client) or rely on the exact-evidence GitHub fallback explainer. " +
  "DeepWiki explains; exact GitHub source evidence verifies — no run may depend exclusively on DeepWiki.";

/**
 * Optional DeepWiki enrichment adapter. DeepWiki output is enrichment, not
 * proof: answers are returned with verified=false until exact evidence
 * confirms them.
 */
export class DeepWikiExplainer implements RepoExplainer {
  private readonly config: DeepWikiExplainerConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(config: DeepWikiExplainerConfig = {}) {
    this.config = config;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.now = config.now ?? (() => new Date());
  }

  get configured(): boolean {
    return typeof this.config.askQuestion === "function";
  }

  private async checkVisibility(repo: DeepWikiRepoRef): Promise<{ allowed: true } | { allowed: false; reason: string }> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo.repo) || repo.repo.split("/").some((part) => part === "." || part === "..")) {
      return { allowed: false, reason: "DeepWiki requires a GitHub owner/name repository identifier." };
    }
    const reported: DeepWikiVisibility = repo.private === true
      ? "private"
      : repo.visibility ?? (repo.private === false ? "public" : "unknown");
    let visibility: DeepWikiVisibility = reported;
    if (reported !== "private" && reported !== "internal" && this.config.getVisibility) {
      try {
        visibility = await this.config.getVisibility(repo);
      } catch {
        visibility = "unknown";
      }
    }
    if (visibility === "public" || ((visibility === "private" || visibility === "internal") && this.config.allowPrivate === true)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: visibility === "private" || visibility === "internal"
        ? "DeepWiki access to private repositories requires explicit opt-in."
        : "DeepWiki requires a confirmed public repository.",
    };
  }

  /**
   * Cheap availability probe: does a DeepWiki page exist for this repo?
   * Never throws for network issues — reports available:false with a reason
   * so callers fall back to exact GitHub source evidence.
   */
  async canExplain(repo: DeepWikiRepoRef): Promise<CapabilityResult> {
    if (!this.configured) {
      return {
        provider: "deepwiki",
        available: false,
        reason: "DeepWiki bridge not configured. " + NOT_CONFIGURED_HINT,
      };
    }
    const access = await this.checkVisibility(repo);
    if (!access.allowed) {
      return {
        provider: "deepwiki",
        available: false,
        reason: access.reason,
      };
    }
    try {
      const response = await this.fetchImpl(`https://deepwiki.com/${repo.repo}`, {
        method: "HEAD",
        redirect: "follow",
      });
      if (!response.ok) {
        return {
          provider: "deepwiki",
          available: false,
          indexed: false,
          reason: `DeepWiki page returned HTTP ${response.status}.`,
        };
      }
      const freshness = await this.collectFreshness(repo.repo, response);
      return applyFreshnessPolicy(
        {
          provider: "deepwiki",
          available: true,
          indexed: true,
          lastIndexedAt: freshness.lastIndexedAt,
          indexedCommit: freshness.indexedCommit,
        },
        { maxAgeDays: this.config.maxAgeDays },
        this.now,
      );
    } catch (error) {
      return {
        provider: "deepwiki",
        available: false,
        reason: `DeepWiki reachability check failed: ${(error as Error).message}`,
      };
    }
  }

  /**
   * Collect freshness metadata: prefer the injected getFreshness bridge,
   * fall back to the HTTP last-modified header of the reachability probe.
   */
  private async collectFreshness(repo: string, response: Response): Promise<DeepWikiFreshness> {
    if (this.config.getFreshness) {
      try {
        return await this.config.getFreshness(repo);
      } catch {
        // Freshness bridge failure is non-fatal; fall through to headers.
      }
    }
    const lastModified = response.headers?.get?.("last-modified");
    if (lastModified) {
      const parsed = Date.parse(lastModified);
      if (!Number.isNaN(parsed)) return { lastIndexedAt: new Date(parsed).toISOString() };
    }
    return {};
  }

  async explain(input: ExplainInput & { repo: DeepWikiRepoRef }): Promise<ExplainOutput> {
    if (input.repo.private === true || input.repo.visibility === "private" || input.repo.visibility === "internal") {
      if (this.config.allowPrivate !== true) {
        throw new ResearchError("access_denied", "DeepWiki access to private repositories requires explicit opt-in.", { recoverable: false });
      }
    }
    const ask = this.config.askQuestion;
    if (!ask) throw providerNotConfigured("DeepWiki", NOT_CONFIGURED_HINT);
    const access = await this.checkVisibility(input.repo);
    if (!access.allowed) {
      throw new ResearchError("access_denied", access.reason, { recoverable: false });
    }

    // Re-apply the per-call freshness policy on top of the config default
    // (the policy only ever escalates toward stale, never un-stales).
    const capability = applyFreshnessPolicy(
      await this.canExplain(input.repo),
      input.freshnessPolicy ?? {},
      this.now,
    );
    const warnings: string[] = [];
    if (!capability.available) {
      warnings.push(
        `DeepWiki unavailable for ${input.repo.repo}: ${capability.reason ?? "unknown"}. Use the exact-evidence GitHub fallback.`,
      );
      return { provider: "deepwiki", repo: input.repo.repo, answers: [], freshness: capability, warnings };
    }
    if (capability.stale) {
      warnings.push(
        `DeepWiki index for ${input.repo.repo} looks stale; verify all critical claims with exact source reads.`,
      );
    }

    const answers = [];
    for (const question of input.questions) {
      const answer = await ask(input.repo.repo, question);
      answers.push({
        question,
        answer,
        evidence: [],
        confidence: 0.5,
        // DeepWiki answers are enrichment, never proof, until verified
        // against exact source anchors.
        verified: false,
      });
    }
    warnings.push(
      "DeepWiki answers are unverified enrichment. Verify critical claims with exact file evidence before planning.",
    );
    return { provider: "deepwiki", repo: input.repo.repo, answers, freshness: capability, warnings };
  }
}

export const DEFAULT_FRESHNESS_MAX_AGE_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Apply a freshness policy (docs/05_deepwiki_adapter.md) to a capability
 * result: mark it stale when the index is older than maxAgeDays (default 30)
 * or when a commit check is required but no indexedCommit is available.
 * Escalates only — an already-stale capability stays stale.
 */
export function applyFreshnessPolicy(
  capability: CapabilityResult,
  policy: { maxAgeDays?: number; requireCommitCheck?: boolean } = {},
  now: () => Date = () => new Date(),
): CapabilityResult {
  if (!capability.available) return capability;
  const maxAgeDays = policy.maxAgeDays ?? DEFAULT_FRESHNESS_MAX_AGE_DAYS;
  let stale = capability.stale ?? false;
  let reason = capability.reason;

  if (!stale && capability.lastIndexedAt) {
    const parsed = Date.parse(capability.lastIndexedAt);
    if (!Number.isNaN(parsed)) {
      const ageDays = (now().getTime() - parsed) / DAY_MS;
      if (ageDays > maxAgeDays) {
        stale = true;
        reason = `DeepWiki index is ~${Math.floor(ageDays)} day(s) old (freshness window: ${maxAgeDays} day(s)).`;
      }
    }
  }
  if (!stale && policy.requireCommitCheck && !capability.indexedCommit) {
    stale = true;
    reason =
      "Freshness policy requires an indexed-commit check, but DeepWiki reported no indexedCommit.";
  }

  return { ...capability, stale, ...(reason !== undefined ? { reason } : {}) };
}
