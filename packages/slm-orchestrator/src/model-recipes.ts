/**
 * Machine-size → recommended Ollama model mapping.
 *
 * Models are ranked by minimum RAM requirement. The recommender picks the
 * largest model that fits in the available RAM, favouring better quality at
 * the cost of slightly more memory.
 */

export interface ModelRecipe {
  /** Ollama model tag (used with `ollama pull` and as the provider model name). */
  ollamaTag: string;
  /** Human-readable name. */
  name: string;
  /** Minimum total system RAM required in GB. */
  minRamGb: number;
  /** Short description of the model's suitability. */
  description: string;
  /** Approximate context window in tokens. */
  contextTokens: number;
}

/**
 * Ordered by minRamGb ASC. The recommender picks the highest-ranked model
 * whose minRamGb is <= available RAM.
 */
export const MODEL_RECIPES: readonly ModelRecipe[] = [
  {
    ollamaTag: "phi3:mini",
    name: "Phi-3 Mini",
    minRamGb: 4,
    description: "4 GB — smallest footprint; good for lookup & summarisation",
    contextTokens: 4096,
  },
  {
    ollamaTag: "qwen2.5-coder:1.5b",
    name: "Qwen2.5-Coder 1.5B",
    minRamGb: 4,
    description: "4 GB — fast, code-tuned; default for tool handlers",
    contextTokens: 8192,
  },
  {
    ollamaTag: "qwen2.5-coder:7b",
    name: "Qwen2.5-Coder 7B",
    minRamGb: 16,
    description: "16 GB — balanced quality/speed; recommended orchestrator",
    contextTokens: 32768,
  },
  {
    ollamaTag: "qwen2.5-coder:14b",
    name: "Qwen2.5-Coder 14B",
    minRamGb: 32,
    description: "32 GB — best code quality; use when 32+ GB available",
    contextTokens: 65536,
  },
] as const;

/**
 * Recommend the best model for the given amount of available RAM.
 * Returns the highest-ranked model whose minRamGb is ≤ totalRamGb.
 * Falls back to the smallest model if none fits.
 */
export function recommendModel(totalRamGb: number): ModelRecipe {
  const sorted = [...MODEL_RECIPES].sort((a, b) => b.minRamGb - a.minRamGb);
  const match = sorted.find((r) => r.minRamGb <= totalRamGb);
  return match ?? (MODEL_RECIPES[0] as ModelRecipe);
}

/**
 * Return all recipes, sorted by minRamGb ascending.
 */
export function allRecipes(): readonly ModelRecipe[] {
  return [...MODEL_RECIPES].sort((a, b) => a.minRamGb - b.minRamGb);
}

/**
 * Detect the total system RAM in GB using Node.js `os.totalmem()`.
 * Returns the value or 0 if unavailable.
 */
export async function detectSystemRamGb(): Promise<number> {
  try {
    const { totalmem } = await import("node:os");
    return Math.floor(totalmem() / (1024 * 1024 * 1024));
  } catch {
    return 0;
  }
}
