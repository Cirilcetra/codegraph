import { readFile, stat } from "node:fs/promises";
import { cpus } from "node:os";
import { join } from "node:path";
import { extname } from "node:path";
import { createHash } from "node:crypto";
import ignore from "ignore";
import type { GraphDb, UpsertEdgeInput, UpsertNodeInput } from "@codegraph/graph-db";
import type { LlmRouter } from "@codegraph/llm-router";
import type { GraphEdge, GraphNode } from "@codegraph/shared";
import { embedNodes, type EmbeddedNode } from "./embedder.js";
import { enrichNodes } from "./enricher.js";
import { extractFile, resolveEdges } from "./extractors/index.js";
import { extractMarkdownFile } from "./extractors/extract-markdown.js";
import { linkDocuments } from "./doc-linker.js";
import { buildFeatureClusters } from "./feature-clusterer.js";
import { loadTsconfigPaths } from "./tsconfig.js";
import { detectLanguage } from "./parser.js";
import { walkRepo } from "./repo-walker.js";

export interface IndexRepoOptions {
  repoId: string;
  repoPath: string;
  graphDb: GraphDb;
  router?: LlmRouter;
  /** Parallelism for in-process parsing. Defaults to `os.cpus().length`. */
  parallelism?: number;
  /** Set to false in tests to skip the (slow) embedding network call. */
  skipEmbeddings?: boolean;
  /**
   * Parse `.md` files and create Document nodes + DOCUMENTS edges.
   * Defaults to true when `.md` files are present in the repo.
   */
  enableMarkdownDocs?: boolean;
  /**
   * Run Louvain feature clustering after indexing and name each cluster with the LLM.
   * Requires `router` to be supplied. Defaults to false.
   */
  enableFeatureClustering?: boolean;
  /**
   * When true, compare file content hashes against the stored graph and only re-parse
   * changed/new files. Deleted files are removed from the graph. Falls back to a full
   * index when no prior data exists.
   */
  incremental?: boolean | undefined;
  onProgress?: (e: ProgressEvent) => void;
}

export type ProgressEvent =
  | { type: "walk"; files: number }
  | { type: "incremental"; changed: number; added: number; deleted: number; unchanged: number }
  | { type: "parse"; parsed: number; total: number }
  | { type: "embed"; embedded: number; total: number }
  | { type: "upsert"; nodes: number; edges: number }
  | { type: "enrich"; enriched: number; total: number };

export interface IndexResult {
  durationMs: number;
  parsedFiles: number;
  failedFiles: number;
  nodes: number;
  edges: number;
  embeddings: number;
  droppedEdges: number;
  enriched: number;
  documents: number;
  features: number;
  /** Number of files skipped (unchanged) during incremental indexing. */
  skippedFiles: number;
  /** Number of files re-parsed because content changed. */
  changedFiles: number;
  /** Number of files removed from the graph (deleted from disk). */
  deletedFiles: number;
}

/**
 * Top-level indexer. Sequence:
 *   1. Walk the repo (gitignore-aware), classify by language.
 *   2. Parse + extract per file with bounded concurrency.
 *   3. Resolve cross-file edge targets (CALLS / RENDERS / IMPORTS / INHERITS).
 *   4. Embed every non-File node so the vectors are ready before we touch the graph.
 *   5. Wipe the repo's slice and write nodes (with embeddings folded into the property
 *      map of the CREATE) + edges.
 *
 * Why embeddings are folded into the initial CREATE rather than back-filled via
 * `SET n.embedding = ...`: Kuzu 0.11.x rejects writes to a vector-indexed column
 * (kuzudb/kuzu#5965), so codegraph v0.1.x deliberately skips the HNSW index and uses
 * brute-force `array_cosine_similarity` for semantic search. Putting the vector in the
 * CREATE clause makes the path identical whether or not embeddings exist.
 *
 * Phase 1 is a full-repo index. Incremental re-index lands in Phase 3 with the webhook
 * flow.
 */
export async function indexRepo(opts: IndexRepoOptions): Promise<IndexResult> {
  const start = Date.now();
  const parallelism = Math.max(1, opts.parallelism ?? cpus().length);

  const files = await walkRepo(opts.repoPath);
  opts.onProgress?.({ type: "walk", files: files.length });

  const parsable = files
    .map((rel) => ({ rel, language: detectLanguage(rel) }))
    .filter((f): f is { rel: string; language: NonNullable<ReturnType<typeof detectLanguage>> } =>
      f.language !== null,
    );

  // Markdown files are collected separately — they don't go through tree-sitter.
  const enableMarkdown = opts.enableMarkdownDocs !== false;
  const markdownFiles = enableMarkdown
    ? files.filter((rel) => extname(rel).toLowerCase() === ".md")
    : [];

  // --- Incremental diff ---
  let filesToParse = parsable;
  let mdToParse = markdownFiles;
  let deletedPaths: string[] = [];
  let skippedFiles = 0;
  let changedFiles = 0;
  let deletedFiles = 0;
  let isIncremental = false;

  if (opts.incremental) {
    const storedHashes = await opts.graphDb.getFileHashes(opts.repoId);

    if (storedHashes.size > 0) {
      isIncremental = true;
      const currentPathsSet = new Set([...parsable.map((f) => f.rel), ...markdownFiles]);

      // Detect deleted files
      for (const storedPath of storedHashes.keys()) {
        if (!currentPathsSet.has(storedPath)) {
          deletedPaths.push(storedPath);
        }
      }
      deletedFiles = deletedPaths.length;

      // Partition parsable files into changed vs unchanged
      const changedParsable: typeof parsable = [];
      for (const entry of parsable) {
        const abs = join(opts.repoPath, entry.rel);
        try {
          const source = await readFile(abs, "utf8");
          const hash = hashFileContent(source);
          const stored = storedHashes.get(entry.rel);
          if (stored === hash) {
            skippedFiles++;
            continue;
          }
        } catch {
          // Can't read file — treat as changed
        }
        changedParsable.push(entry);
      }

      // Partition markdown files similarly
      const changedMd: string[] = [];
      for (const rel of markdownFiles) {
        const abs = join(opts.repoPath, rel);
        try {
          const source = await readFile(abs, "utf8");
          const hash = hashFileContent(source);
          const stored = storedHashes.get(rel);
          if (stored === hash) {
            skippedFiles++;
            continue;
          }
        } catch {
          // Can't read file — treat as changed
        }
        changedMd.push(rel);
      }

      changedFiles = changedParsable.length + changedMd.length;
      filesToParse = changedParsable;
      mdToParse = changedMd;

      opts.onProgress?.({
        type: "incremental",
        changed: changedFiles,
        added: changedParsable.filter((f) => !storedHashes.has(f.rel)).length,
        deleted: deletedFiles,
        unchanged: skippedFiles,
      });
    }
    // If storedHashes is empty, fall through to full index
  }

  const knownFilePaths = new Set(parsable.map((f) => f.rel));

  const allNodes: GraphNode[] = [];
  const allEdges: GraphEdge[] = [];
  let parsedCount = 0;
  let failed = 0;

  await runWithConcurrency(filesToParse, parallelism, async (entry) => {
    const abs = join(opts.repoPath, entry.rel);
    try {
      const source = await readFile(abs, "utf8");
      const result = await extractFile({
        repoId: opts.repoId,
        relativePath: entry.rel,
        absolutePath: abs,
        language: entry.language,
        source,
      });
      allNodes.push(result.file, ...result.nodes);
      allEdges.push(...result.edges);
    } catch (_err) {
      failed++;
    } finally {
      parsedCount++;
      opts.onProgress?.({ type: "parse", parsed: parsedCount, total: filesToParse.length });
    }
  });

  // --- Markdown extraction ---
  const allDocRefs = new Map<string, string[]>();
  const docNodes: GraphNode[] = [];

  for (const rel of mdToParse) {
    const abs = join(opts.repoPath, rel);
    try {
      const source = await readFile(abs, "utf8");
      const result = extractMarkdownFile({
        repoId: opts.repoId,
        relativePath: rel,
        source,
      });
      docNodes.push(...result.nodes);
      for (const [docId, refs] of result.codeRefs.entries()) {
        allDocRefs.set(docId, refs);
      }
    } catch {
      // Non-fatal — markdown parse errors don't block code indexing
    }
  }

  // Link docs to code symbols now that we have both sets of nodes
  const docEdges = linkDocuments({
    documentNodes: docNodes,
    codeRefs: allDocRefs,
    codeNodes: allNodes,
  });

  allNodes.push(...docNodes);
  allEdges.push(...docEdges);

  const tsconfigPaths = await loadTsconfigPaths(opts.repoPath);
  const { resolved, dropped } = resolveEdges({
    repoId: opts.repoId,
    nodes: allNodes,
    edges: allEdges,
    knownFilePaths,
    ...(tsconfigPaths ? { tsconfigPaths } : {}),
  });

  let embeddedById: Map<string, EmbeddedNode> = new Map();
  if (!opts.skipEmbeddings && opts.router) {
    const embedded = await embedNodes(allNodes, {
      router: opts.router,
      onBatch: ({ embedded, total }) =>
        opts.onProgress?.({ type: "embed", embedded, total }),
    });
    embeddedById = new Map(embedded.map((e) => [e.id, e]));
  }

  const nodePayload: UpsertNodeInput[] = allNodes.map((n) => {
    const e = embeddedById.get(n.id);
    const base = n as unknown as UpsertNodeInput;
    if (!e) return base;
    return { ...base, embedding: e.embedding, embeddingNamespace: e.embeddingNamespace };
  });

  if (isIncremental) {
    // Delete only the changed + deleted file paths, then re-insert the changed ones.
    const pathsToDelete = [
      ...filesToParse.map((f) => f.rel),
      ...mdToParse,
      ...deletedPaths,
    ];
    if (pathsToDelete.length > 0) {
      await opts.graphDb.deleteByRepo(opts.repoId, pathsToDelete);
    }
  } else {
    // Full index: wipe the repo's entire slice.
    await opts.graphDb.deleteByRepo(opts.repoId);
  }

  await opts.graphDb.upsertNodes(nodePayload);
  await opts.graphDb.upsertEdges(resolved as unknown as UpsertEdgeInput[]);
  opts.onProgress?.({ type: "upsert", nodes: allNodes.length, edges: resolved.length });

  // Enrich nodes with derived stats (fanIn, fanOut, layer, isTest, isGenerated).
  // This runs after edges are written so the fanIn/fanOut counts are accurate.
  const enrichResult = await enrichNodes({
    repoId: opts.repoId,
    nodes: allNodes,
    graphDb: opts.graphDb,
    onProgress: ({ enriched, total }) =>
      opts.onProgress?.({ type: "enrich", enriched, total }),
  });

  // --- Feature clustering (optional, requires router) ---
  let featureCount = 0;
  if (opts.enableFeatureClustering && opts.router) {
    try {
      const clusterResult = await buildFeatureClusters({
        repoId: opts.repoId,
        graph: {
          query: async (cypher: string, params?: Record<string, unknown>) => {
            const r = await opts.graphDb.query(cypher, params ?? {});
            return r.data;
          },
        },
        llm: opts.router,
        onProgress: (msg) => void msg,
      });
      if (clusterResult.featureNodes.length > 0) {
        await opts.graphDb.upsertNodes(
          clusterResult.featureNodes as unknown as UpsertNodeInput[],
        );
        await opts.graphDb.upsertEdges(
          clusterResult.edges as unknown as UpsertEdgeInput[],
        );
        featureCount = clusterResult.featureNodes.length;
      }
    } catch {
      // Feature clustering is best-effort — don't fail the whole index
    }
  }

  const embeddingCount = embeddedById.size;

  return {
    durationMs: Date.now() - start,
    parsedFiles: parsedCount - failed,
    failedFiles: failed,
    nodes: allNodes.length,
    edges: resolved.length,
    embeddings: embeddingCount,
    droppedEdges: dropped,
    enriched: enrichResult.enriched,
    documents: docNodes.length,
    features: featureCount,
    skippedFiles,
    changedFiles,
    deletedFiles,
  };
}

/**
 * Lightweight concurrency runner. We deliberately avoid `workerpool` here
 * because tree-sitter wasm initialization in worker_threads requires per-
 * worker grammar reloads, which is a regression for the small repos this
 * tool targets in Phase 1. Switching to true OS threads is a Phase 4
 * optimization once profiling shows we're CPU-bound on multi-million-LOC
 * repos.
 */
async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      const item = items[i];
      if (item === undefined) continue;
      await fn(item);
    }
  });
  await Promise.all(runners);
}

/** Stable content hash used to skip re-parsing unchanged files later. */
export function hashFileContent(source: string): string {
  return createHash("sha1").update(source).digest("hex");
}

/** Helper for callers who only want a stat-based size. */
export async function fileSize(absolutePath: string): Promise<number> {
  const s = await stat(absolutePath);
  return s.size;
}

/** Used by smoke tests / docs to verify that ignore globs apply. */
export function buildIgnoreFilter(patterns: readonly string[]) {
  return ignore().add(patterns as string[]);
}
