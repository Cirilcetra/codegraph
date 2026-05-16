import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolDeps } from "../types.js";
import { affectedByTool } from "./affected-by.js";
import { blastRadiusTool } from "./blast-radius.js";
import { codegraphExpandTool } from "./codegraph-expand.js";
import { codegraphTaskTool } from "./codegraph-task.js";
import { findCallersTool } from "./find-callers.js";
import { findFileTool } from "./find-file.js";
import { getComponentTreeTool } from "./get-component-tree.js";
import { getDependenciesTool } from "./get-dependencies.js";
import { getFileContextTool } from "./get-file-context.js";
import { nlQueryTool } from "./nl-query.js";
import { searchSemanticTool } from "./search-semantic.js";
import { searchSymbolTool } from "./search-symbol.js";
import type { ToolDefinition, ToolInputShape } from "./types.js";
import { jsonResult } from "./util.js";

export const ALL_TOOLS: ReadonlyArray<ToolDefinition<ToolInputShape>> = [
  // Composite + pagination tools — recommended entrypoints
  codegraphTaskTool,
  codegraphExpandTool,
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

/** Register every Phase-2 tool with the provided MCP server, wired to the given deps. */
export function registerAllTools(server: McpServer, deps: ToolDeps): void {
  for (const tool of ALL_TOOLS) {
    server.registerTool(tool.name, tool.config, async (args) => {
      try {
        return await tool.handler(args as never, deps);
      } catch (err) {
        deps.logger?.error("tool handler threw", {
          tool: tool.name,
          error: err instanceof Error ? err.message : String(err),
        });
        return jsonResult(
          {
            tool: tool.name,
            error: err instanceof Error ? err.message : String(err),
          },
          { isError: true },
        );
      }
    });
  }
}

export {
  affectedByTool,
  blastRadiusTool,
  codegraphExpandTool,
  codegraphTaskTool,
  findCallersTool,
  findFileTool,
  getComponentTreeTool,
  getDependenciesTool,
  getFileContextTool,
  nlQueryTool,
  searchSemanticTool,
  searchSymbolTool,
};
export type { ToolDefinition, ToolInputShape } from "./types.js";
