import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import type { ToolDeps } from "../types.js";

/**
 * Map of zod schemas used as a tool's input. We accept an open shape so individual tool
 * modules can define their own field set without us having to manually thread generics.
 */
export type ToolInputShape = Record<string, z.ZodTypeAny>;

export interface ToolConfig<TInput extends ToolInputShape> {
  title?: string;
  description: string;
  inputSchema: TInput;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export type ToolHandler<TInput extends ToolInputShape> = (
  args: { [K in keyof TInput]: z.infer<TInput[K]> },
  deps: ToolDeps,
) => Promise<CallToolResult>;

export interface ToolDefinition<TInput extends ToolInputShape = ToolInputShape> {
  name: string;
  config: ToolConfig<TInput>;
  handler: ToolHandler<TInput>;
}
