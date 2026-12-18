import { Context } from "effect";
import type { RepoExplainer } from "./EvidenceProvider.js";

export type { CapabilityResult, ExplainInput, ExplainOutput, RepoExplainer } from "./EvidenceProvider.js";

export const RepoExplainerPort = Context.Reference<RepoExplainer | null>(
  "research-orchestrator/RepoExplainer",
  { defaultValue: () => null },
);
