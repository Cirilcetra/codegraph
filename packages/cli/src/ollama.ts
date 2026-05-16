import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type OllamaStatus =
  | { status: "ready"; models: string[] }
  | { status: "running-no-models"; models: string[] }
  | { status: "installed-not-running" }
  | { status: "not-installed" };

/** Default models used for the local-ollama preset. */
export const LOCAL_MODELS = {
  generation: "qwen2.5-coder:1.5b",
  embeddings: "nomic-embed-text",
} as const;

/**
 * Probes the local Ollama daemon and binary. Returns one of four states:
 * - ready: running with the required models present
 * - running-no-models: running but required models need to be pulled
 * - installed-not-running: binary found but daemon is not reachable
 * - not-installed: binary not found on PATH
 */
export async function detectOllama(): Promise<OllamaStatus> {
  // 1. HTTP probe — fast path, tells us if the daemon is up
  try {
    const res = await fetch("http://localhost:11434/api/tags", {
      signal: AbortSignal.timeout(800),
    });
    if (res.ok) {
      const data = (await res.json()) as { models?: Array<{ name: string }> };
      const models = (data.models ?? []).map((m) => m.name);
      const neededPrefixes = [
        LOCAL_MODELS.generation.split(":")[0]!,
        LOCAL_MODELS.embeddings,
      ];
      const hasAll = neededPrefixes.every((prefix) =>
        models.some((m) => m.startsWith(prefix)),
      );
      return hasAll
        ? { status: "ready", models }
        : { status: "running-no-models", models };
    }
  } catch {
    // fall through to binary check
  }

  // 2. Binary check — distinguishes "installed but not running" from "not installed"
  try {
    await execFileAsync("ollama", ["--version"], { timeout: 2000 });
    return { status: "installed-not-running" };
  } catch {
    // fall through
  }

  return { status: "not-installed" };
}
