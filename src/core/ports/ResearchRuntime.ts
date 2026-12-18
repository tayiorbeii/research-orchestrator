import { Context } from "effect";
import type { Effect, Scope } from "effect";
import type { BudgetLimits } from "../../schemas/researchBrief.js";
import type { CacheStore } from "./CacheStore.js";
import type { ResearchRun } from "../../schemas/researchRun.js";
import type { EvidenceProvider } from "./EvidenceProvider.js";

export interface RunStore {
  loadRun(runId: string): Promise<ResearchRun>;
  saveRun(run: ResearchRun): Promise<string>;
}

export interface EvidenceOptions {
  mode?: "mock" | "octocode" | "github" | "gh" | "hybrid";
  pinRevisions?: boolean;
  noCache?: boolean;
}

export interface ResearchRuntime {
  evidence(options: EvidenceOptions): Effect.Effect<EvidenceProvider, unknown, Scope.Scope>;
  runs: RunStore;
  cache(): Effect.Effect<CacheStore, unknown, Scope.Scope>;
  doctor(): Promise<{ ready: boolean; lines: string[] }>;
  eval(outFile?: string): Promise<Record<string, unknown>>;
  onBudgets?(budgets: BudgetLimits): void;
}

export const ResearchRuntimePort = Context.Service<ResearchRuntime>("research-orchestrator/ResearchRuntime");

export class ResearchCacheReadError extends Error {
  constructor(readonly code: "not_found" | "corrupt_json" | "unknown_schema_version", message: string) {
    super(message);
    this.name = "ResearchCacheReadError";
  }
}
