// Library entrypoint for research-orchestrator.
export * from "./schemas/index.js";
export { normalizeFeatureSpec } from "./core/normalizeFeatureSpec.js";
export { collectEvidence, proofTargetsFromFeatureSpec, type ProofTargets } from "./core/collectEvidence.js";
export { scoreCandidate } from "./core/scoreCandidate.js";
export { extractPattern, type ExtractedPattern } from "./core/extractPattern.js";
export { writeArtifacts, type WriteArtifactsOptions } from "./core/writeArtifacts.js";
export { runPipeline, runAnchors, type RunPipelineOptions } from "./core/pipeline.js";
export { assessBriefClaims, briefFacts, claimIdFor } from "./core/assessment/claimLedger.js";
export { deriveBriefReport, renderBriefResearchMd, renderBriefPlanMd, renderBriefChecklistMd, type BriefReport } from "./core/report/briefReport.js";
export { proofTargetsFromBrief, briefFeatureSpec } from "./core/brief/proofTargets.js";
export { validateBrief, type BriefIssue } from "./core/brief/validateBrief.js";
export { draftBriefFromGoal } from "./core/brief/draftBriefFromGoal.js";
export { compileProbes } from "./core/brief/compileProbes.js";
export { executeBrief, type ExecuteBriefDeps } from "./core/brief/executeBrief.js";
export { redactSecrets, redactObject } from "./core/redact.js";
export { ResearchError, providerNotConfigured, type ResearchErrorCode } from "./core/errors.js";
export * from "./adapters/EvidenceProvider.js";
export { MockEvidenceProvider, MOCK_FILE_CONTENTS } from "./adapters/MockEvidenceProvider.js";
export {
  GitHubEvidenceProvider,
  type GitHubEvidenceProviderConfig,
} from "./adapters/GitHubEvidenceProvider.js";
export {
  GhGitHubEvidenceProvider,
  type GhGitHubEvidenceProviderConfig,
} from "./adapters/github-gh/index.js";
export {
  DeepWikiExplainer,
  applyFreshnessPolicy,
  DEFAULT_FRESHNESS_MAX_AGE_DAYS,
  type DeepWikiExplainerConfig,
  type DeepWikiFreshness,
} from "./adapters/DeepWikiExplainer.js";
export {
  HybridRepoExplainer,
  verifyAnswerAgainstAnchors,
  type HybridRepoExplainerConfig,
} from "./adapters/HybridRepoExplainer.js";
export {
  DeepWikiMcpClient,
  DeepWikiOrientationExplainer,
  makeDeepWikiOrientationLayer,
  type DeepWikiCallToolArgs,
  type DeepWikiContext,
  type DeepWikiEvidenceStatus,
  type DeepWikiMcpClientOptions,
  type DeepWikiOrientationAnswer,
  type DeepWikiOrientationOptions,
  type DeepWikiOrientationOutput,
  type DeepWikiQuestionTool,
  type DeepWikiReadTool,
  type DeepWikiRepoRef,
  type DeepWikiRepoVisibility,
  type DeepWikiTool,
} from "./adapters/deepwiki-mcp/index.js";
export { FileResearchCache } from "./cache/FileResearchCache.js";
export { createServer } from "./mcp/server.js";
export { findImplementations } from "./mcp/tools/findImplementations.js";
export { planResearch } from "./mcp/tools/planResearch.js";
export { scoreRepos } from "./mcp/tools/scoreRepos.js";
export { explainRepoPattern, type ExplainRepoPatternOptions } from "./mcp/tools/explainRepoPattern.js";
export { writePlanArtifact } from "./mcp/tools/writePlanArtifact.js";
export { runEval, completenessScore } from "./eval/runEval.js";
export { BENCHMARK_TASKS } from "./eval/benchmarkTasks.js";
export * from "./core/contracts/index.js";
export * from "./surfaces/index.js";
