import type { LlmRouter } from "@codegraph/llm-router";
import type { GraphNode } from "@codegraph/shared";

export interface EmbedderOptions {
  router: LlmRouter;
  /** Max items per `embed()` call. Defaults to 100 per the build plan. */
  batchSize?: number;
  /** Hook for progress reporting from the CLI. */
  onBatch?: (info: { batchIndex: number; total: number; embedded: number }) => void;
}

export interface EmbeddedNode {
  id: string;
  embedding: number[];
  embeddingNamespace: string;
}

/**
 * Embedding input format from the build plan:
 *   `${kind} ${name}\n${signature}\n${leadingComment}`
 *
 * File nodes are excluded - we embed *symbols*, not raw files.
 */
export function buildEmbeddingInput(node: GraphNode): string {
  const sig = node.signature ?? "";
  const comment = node.leadingComment ?? "";
  return `${node.kind} ${node.name}\n${sig}\n${comment}`.trim();
}

export async function embedNodes(
  nodes: GraphNode[],
  opts: EmbedderOptions,
): Promise<EmbeddedNode[]> {
  const batchSize = opts.batchSize ?? 100;
  const candidates = nodes.filter((n) => n.kind !== "File");
  const totalSymbols = candidates.length;
  const result: EmbeddedNode[] = [];
  const namespace = `${opts.router.config.embeddingNamespace.provider}:${opts.router.config.embeddingNamespace.model}:${opts.router.config.embeddingNamespace.dimension}`;
  for (let i = 0; i < candidates.length; i += batchSize) {
    const slice = candidates.slice(i, i + batchSize);
    const inputs = slice.map(buildEmbeddingInput);
    const vectors = await opts.router.embed(inputs);
    for (let j = 0; j < slice.length; j++) {
      const node = slice[j];
      const vec = vectors[j];
      if (!node || !vec) continue;
      result.push({ id: node.id, embedding: vec, embeddingNamespace: namespace });
    }
    opts.onBatch?.({
      batchIndex: i / batchSize,
      total: totalSymbols,
      embedded: result.length,
    });
  }
  return result;
}
