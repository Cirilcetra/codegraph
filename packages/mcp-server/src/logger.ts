import type { Logger } from "./types.js";

/** Minimal stderr JSON logger. Stdout is reserved for MCP-over-stdio future use. */
export function createConsoleLogger(level: "info" | "warn" | "error" = "info"): Logger {
  const levels = { info: 10, warn: 20, error: 30 };
  const min = levels[level];
  const emit = (lvl: "info" | "warn" | "error", msg: string, meta?: Record<string, unknown>) => {
    if (levels[lvl] < min) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level: lvl, msg, ...meta });
    process.stderr.write(`${line}\n`);
  };
  return {
    info: (msg, meta) => emit("info", msg, meta),
    warn: (msg, meta) => emit("warn", msg, meta),
    error: (msg, meta) => emit("error", msg, meta),
  };
}
