import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolDeps } from "../types.js";
import { affectedByTool } from "./affected-by.js";
import { blastRadiusTool } from "./blast-radius.js";
import { coChangePartnersTool } from "./co-change-partners.js";
import { codegraphExecuteTool } from "./codegraph-execute.js";
import { codegraphExpandTool } from "./codegraph-expand.js";
import { codegraphPlanTool } from "./codegraph-plan.js";
import { codegraphTaskTool } from "./codegraph-task.js";
import { coverageTool } from "./coverage.js";
import { describeFeatureTool } from "./describe-feature.js";
import { explainTool } from "./explain.js";
import { extractModuleTool } from "./extract-module.js";
import { findCallersTool } from "./find-callers.js";
import { findDeadCodeTool } from "./find-dead-code.js";
import { findFileTool } from "./find-file.js";
import { findStaleDocsTool } from "./find-stale-docs.js";
import { getComponentTreeTool } from "./get-component-tree.js";
import { getDependenciesTool } from "./get-dependencies.js";
import { getFileContextTool } from "./get-file-context.js";
import { healthTool } from "./health.js";
import { listFeaturesTool } from "./list-features.js";
import { nlQueryTool } from "./nl-query.js";
import { recallTool } from "./recall.js";
import { recentChangesTool } from "./recent-changes.js";
import { recentDecisionsTool } from "./recent-decisions.js";
import { renameSymbolTool } from "./rename-symbol.js";
import { searchMemoryTool } from "./search-memory.js";
import { searchSemanticTool } from "./search-semantic.js";
import { searchSymbolTool } from "./search-symbol.js";
import { whoOwnsTool } from "./who-owns.js";
import type { ToolDefinition, ToolInputShape } from "./types.js";
import { registerToolsWithQueryLog } from "../middleware/query-log.js";

export const ALL_TOOLS: ReadonlyArray<ToolDefinition<ToolInputShape>> = [
  // Composite + orchestration tools — recommended entrypoints
  codegraphTaskTool,
  codegraphExpandTool,
  // Phase 1 — meaning layer tools
  explainTool,
  findStaleDocsTool,
  describeFeatureTool,
  listFeaturesTool,
  // Phase 2 Week 3 — git history
  whoOwnsTool,
  recentChangesTool,
  coChangePartnersTool,
  // Phase 2 Week 4 — coverage + errors
  coverageTool,
  healthTool,
  // Phase 2 Week 5 — memory
  recallTool,
  recentDecisionsTool,
  searchMemoryTool,
  // Phase 3 — SLM orchestrator tools
  codegraphPlanTool,
  codegraphExecuteTool,
  // Phase 3 — deterministic refactor tools
  renameSymbolTool,
  extractModuleTool,
  findDeadCodeTool,
  // Atomic tools — available for fine-grained control
  searchSymbolTool,
  findFileTool,
  searchSemanticTool,
  getFileContextTool,
  findCallersTool,
  getComponentTreeTool,
  affectedByTool,
  getDependenciesTool,
  blastRadiusTool,
  nlQueryTool,
] as unknown as ReadonlyArray<ToolDefinition<ToolInputShape>>;

/** Register every tool with the MCP server, wired to the given deps.
 * Routes through the query-log middleware so calls are recorded when
 * `deps.queryLogPath` is set.
 */
export function registerAllTools(server: McpServer, deps: ToolDeps): void {
  registerToolsWithQueryLog(server, ALL_TOOLS, deps);
}

export {
  affectedByTool,
  blastRadiusTool,
  coChangePartnersTool,
  codegraphExecuteTool,
  codegraphExpandTool,
  codegraphPlanTool,
  codegraphTaskTool,
  coverageTool,
  describeFeatureTool,
  explainTool,
  extractModuleTool,
  findCallersTool,
  findDeadCodeTool,
  findFileTool,
  findStaleDocsTool,
  getComponentTreeTool,
  getDependenciesTool,
  getFileContextTool,
  healthTool,
  listFeaturesTool,
  nlQueryTool,
  recallTool,
  recentChangesTool,
  recentDecisionsTool,
  renameSymbolTool,
  searchMemoryTool,
  searchSemanticTool,
  searchSymbolTool,
  whoOwnsTool,
};
export type { ToolDefinition, ToolInputShape } from "./types.js";
