import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolDeps } from "../types.js";
import type { ToolDefinition, ToolInputShape } from "../tools/types.js";

/**
 * Wrap every tool registration with a query-log interceptor that appends a
 * JSONL entry to `deps.queryLogPath` on each successful tool call.
 *
 * The log entry shape:
 *   { ts, tool, args, resultSummary }
 *
 * When `deps.queryLogPath` is falsy, registration is a no-op passthrough so
 * the middleware is fully opt-in.
 */
export function registerToolsWithQueryLog(
  server: McpServer,
  tools: ReadonlyArray<ToolDefinition<ToolInputShape>>,
  deps: ToolDeps,
): void {
  const logPath = deps.queryLogPath;

  for (const tool of tools) {
    server.registerTool(tool.name, tool.config, async (args) => {
      try {
        const result = await tool.handler(args as never, deps);

        if (logPath) {
          // Fire-and-forget log write — never block the tool response
          void writeQueryLogEntry(logPath, tool.name, args as Record<string, unknown>, result);
        }

        return result;
      } catch (err) {
        deps.logger?.error("tool handler threw", {
          tool: tool.name,
          error: err instanceof Error ? err.message : String(err),
        });
        const { jsonResult } = await import("../tools/util.js");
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

async function writeQueryLogEntry(
  logPath: string,
  toolName: string,
  args: Record<string, unknown>,
  result: unknown,
): Promise<void> {
  try {
    await mkdir(dirname(logPath), { recursive: true });

    // Build a short resultSummary without leaking large payloads
    const resultSummary = buildResultSummary(result);

    const entry = JSON.stringify({
      ts: new Date().toISOString(),
      tool: toolName,
      args,
      resultSummary,
    });

    await appendFile(logPath, `${entry}\n`, "utf8");
  } catch {
    // Log write failures are silently ignored — never crash a tool call
  }
}

function buildResultSummary(result: unknown): string {
  if (!result || typeof result !== "object") return String(result);

  const r = result as Record<string, unknown>;
  const content = r.content;
  if (!Array.isArray(content) || content.length === 0) return "(no content)";

  const first = content[0] as Record<string, unknown> | undefined;
  if (!first || typeof first.text !== "string") return "(non-text result)";

  // Return the first 200 chars of the text payload
  return first.text.slice(0, 200);
}
