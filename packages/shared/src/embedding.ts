/**
 * Embedding namespace is the tuple that uniquely identifies a vector space.
 * Every stored embedding tags itself with this namespace string so switching
 * providers later triggers a re-embed instead of silent retrieval drift.
 *
 * Format: `${provider}:${model}:${dimension}`
 */
export interface EmbeddingNamespace {
  provider: string;
  model: string;
  dimension: number;
}

export function namespaceToString(ns: EmbeddingNamespace): string {
  return `${ns.provider}:${ns.model}:${ns.dimension}`;
}

export function parseNamespace(s: string): EmbeddingNamespace | null {
  const parts = s.split(":");
  if (parts.length !== 3) return null;
  const [provider, model, dimensionStr] = parts;
  if (!provider || !model || !dimensionStr) return null;
  const dimension = Number(dimensionStr);
  if (!Number.isFinite(dimension) || dimension <= 0) return null;
  return { provider, model, dimension };
}
