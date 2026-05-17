import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { GraphDb, UpsertEdgeInput, UpsertNodeInput } from "@codegraph/graph-db";
import type { LlmRouter } from "@codegraph/llm-router";
import { makeNodeId } from "@codegraph/shared";

export interface MemoryIngestOptions {
  repoId: string;
  repoPath: string;
  graphDb: GraphDb;
  router: LlmRouter;
  /** Max number of raw files to distil per run. Defaults to 20. */
  maxFiles?: number;
}

export interface MemoryIngestResult {
  filesRead: number;
  memoriesCreated: number;
  aboutEdges: number;
}

interface RawSource {
  label: string;
  content: string;
}

const DISTILL_SYSTEM = `You are a codebase memory extractor. Given raw chat transcripts, decision files, and query logs, extract structured learnings.

Return a JSON array of memory objects. Each object has:
  - "title": short (≤10 word) summary
  - "kind": one of "decision" | "gotcha" | "context"
  - "content": 1–4 sentence explanation, written as a future reference note
  - "symbol": optional function/class name this memory is most relevant to (omit if general)

Return ONLY valid JSON. No markdown fences.`;

/**
 * Distillation pipeline. Reads raw transcripts and MCP query logs from the
 * machine-local home dir plus committed decision files from the repo dir, then
 * calls the LLM to extract structured Memory nodes and writes them to the graph
 * with ABOUT edges pointing at relevant Symbol nodes.
 */
export async function ingestMemory(opts: MemoryIngestOptions): Promise<MemoryIngestResult> {
  const maxFiles = opts.maxFiles ?? 20;

  const sources = await collectSources(opts.repoId, opts.repoPath, maxFiles);
  if (sources.length === 0) {
    return { filesRead: 0, memoriesCreated: 0, aboutEdges: 0 };
  }

  const combined = sources.map((s) => `## ${s.label}\n${s.content}`).join("\n\n---\n\n");

  let extracted: Array<{
    title: string;
    kind: "decision" | "gotcha" | "context";
    content: string;
    symbol?: string;
  }> = [];

  try {
    const raw = await opts.router.generate({
      system: DISTILL_SYSTEM,
      messages: [{ role: "user", content: combined.slice(0, 24_000) }],
      maxTokens: 2048,
      temperature: 0.1,
    });
    const jsonStr = extractJson(raw);
    extracted = JSON.parse(jsonStr) as typeof extracted;
  } catch {
    return { filesRead: sources.length, memoriesCreated: 0, aboutEdges: 0 };
  }

  if (!Array.isArray(extracted) || extracted.length === 0) {
    return { filesRead: sources.length, memoriesCreated: 0, aboutEdges: 0 };
  }

  const now = new Date().toISOString();
  const nodes: UpsertNodeInput[] = [];
  const edges: UpsertEdgeInput[] = [];

  for (const item of extracted) {
    if (!item.title || !item.content) continue;

    const memId = makeNodeId({
      repoId: opts.repoId,
      kind: "Memory",
      path: `memory:${item.kind}`,
      name: item.title,
    });

    nodes.push({
      id: memId,
      kind: "Memory",
      repoId: opts.repoId,
      name: item.title,
      path: `memory:${item.kind}`,
      lineStart: 0,
      lineEnd: 0,
      memoryKind: item.kind,
      source: "chat",
      content: item.content,
      chatId: "",
      createdAt: now,
      supersededBy: "",
    });

    // ABOUT edge: Memory → Symbol (if symbol is named and exists)
    if (item.symbol) {
      const symbolRows = await opts.graphDb.query<{ id: string }>(
        "MATCH (n:Symbol) WHERE n.repoId = $repoId AND n.name = $name RETURN n.id AS id LIMIT 5",
        { repoId: opts.repoId, name: item.symbol },
      );
      for (const row of symbolRows.data) {
        edges.push({ kind: "ABOUT", fromId: memId, toId: row.id });
      }
    }
  }

  if (nodes.length > 0) await opts.graphDb.upsertNodes(nodes);
  if (edges.length > 0) await opts.graphDb.upsertEdges(edges);

  return {
    filesRead: sources.length,
    memoriesCreated: nodes.length,
    aboutEdges: edges.length,
  };
}

/** Read a single raw transcript or decision file and create a Memory node from it directly. */
export async function ingestManualMemory(opts: {
  repoId: string;
  symbol: string;
  lesson: string;
  graphDb: GraphDb;
}): Promise<string> {
  const memId = makeNodeId({
    repoId: opts.repoId,
    kind: "Memory",
    path: "memory:context",
    name: opts.lesson.slice(0, 80),
  });

  const now = new Date().toISOString();

  await opts.graphDb.upsertNodes([
    {
      id: memId,
      kind: "Memory",
      repoId: opts.repoId,
      name: opts.lesson.slice(0, 80),
      path: "memory:context",
      lineStart: 0,
      lineEnd: 0,
      memoryKind: "context",
      source: "manual",
      content: opts.lesson,
      chatId: "",
      createdAt: now,
      supersededBy: "",
    },
  ]);

  const symbolRows = await opts.graphDb.query<{ id: string }>(
    "MATCH (n:Symbol) WHERE n.repoId = $repoId AND n.name = $name RETURN n.id AS id LIMIT 5",
    { repoId: opts.repoId, name: opts.symbol },
  );

  const edges: UpsertEdgeInput[] = symbolRows.data.map((row) => ({
    kind: "ABOUT" as const,
    fromId: memId,
    toId: row.id,
  }));
  if (edges.length > 0) await opts.graphDb.upsertEdges(edges);

  return memId;
}

// ---------------------------------------------------------------------------
// Source collectors
// ---------------------------------------------------------------------------

async function collectSources(
  repoId: string,
  repoPath: string,
  maxFiles: number,
): Promise<RawSource[]> {
  const sources: RawSource[] = [];

  // 1. Machine-local raw transcripts
  const rawDir = join(homedir(), ".codegraph", "memory", repoId, "raw");
  try {
    const files = (await readdir(rawDir)).filter((f) => f.endsWith(".md")).slice(0, maxFiles);
    for (const file of files) {
      try {
        const content = await readFile(join(rawDir, file), "utf8");
        sources.push({ label: `transcript:${file}`, content: content.slice(0, 8_000) });
      } catch {
        // Skip
      }
    }
  } catch {
    // No raw transcripts yet
  }

  // 2. MCP query log
  const queryLogPath = join(homedir(), ".codegraph", "memory", repoId, "mcp-queries.jsonl");
  try {
    const raw = await readFile(queryLogPath, "utf8");
    const lines = raw.split("\n").filter(Boolean).slice(-200); // last 200 entries
    if (lines.length > 0) {
      sources.push({ label: "mcp-query-log", content: lines.join("\n").slice(0, 6_000) });
    }
  } catch {
    // No query log yet
  }

  // 3. Repo committed decision files
  const decisionDirs = [
    join(repoPath, ".codegraph", "memory", "decisions"),
    join(repoPath, ".codegraph", "memory", "gotchas"),
  ];
  for (const dir of decisionDirs) {
    try {
      const files = (await readdir(dir)).filter((f) => f.endsWith(".md"));
      for (const file of files) {
        try {
          const content = await readFile(join(dir, file), "utf8");
          sources.push({ label: `decision:${file}`, content: content.slice(0, 4_000) });
        } catch {
          // Skip
        }
      }
    } catch {
      // Dir doesn't exist
    }
  }

  return sources.slice(0, maxFiles);
}

/** Extract a JSON array from an LLM response that may contain prose. */
function extractJson(raw: string): string {
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start !== -1 && end !== -1 && end > start) {
    return raw.slice(start, end + 1);
  }
  return raw.trim();
}
