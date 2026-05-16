/**
 * SemanticCache — embedding-similarity answer cache for codegraph_task.
 *
 * Keys are tuples of:
 *   1. graphContentHash — sha1 of node/edge counts. When the graph changes the cache is
 *      invalidated automatically.
 *   2. cosine similarity of the question embedding against stored entries.
 *
 * A cache hit requires BOTH:
 *   - graphContentHash match (same graph state)
 *   - cosineSimilarity(query, stored) >= SIMILARITY_THRESHOLD
 *
 * Entries are persisted to ~/.codegraph/cache/semantic.json and survive server restarts.
 * When the file grows beyond MAX_ENTRIES the oldest entries are evicted.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

const SIMILARITY_THRESHOLD = 0.92;
const MAX_ENTRIES = 1000;
const WRITE_DEBOUNCE_MS = 2000;

export interface SemanticCacheEntry {
  questionEmbedding: number[];
  answer: string;
  graphContentHash: string;
  createdAt: number;
}

export interface SemanticCacheStats {
  entries: number;
  oldestEntryAge: string;
  filePath: string;
}

export class SemanticCache {
  private entries: SemanticCacheEntry[] = [];
  private loaded = false;
  private writeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly filePath: string = defaultSemanticCachePath()) {}

  static forDefaultPath(): SemanticCache {
    return new SemanticCache(defaultSemanticCachePath());
  }

  /**
   * Lookup a cached answer. Returns null on miss. A hit requires both a matching graph
   * hash and a sufficiently similar question embedding.
   */
  async get(questionEmbedding: number[], graphContentHash: string): Promise<string | null> {
    await this.ensureLoaded();
    let bestScore = -1;
    let bestEntry: SemanticCacheEntry | null = null;

    for (const entry of this.entries) {
      if (entry.graphContentHash !== graphContentHash) continue;
      const score = cosineSimilarity(questionEmbedding, entry.questionEmbedding);
      if (score > bestScore) {
        bestScore = score;
        bestEntry = entry;
      }
    }

    if (bestScore >= SIMILARITY_THRESHOLD && bestEntry) {
      return bestEntry.answer;
    }
    return null;
  }

  /**
   * Store a new entry. Evicts the oldest entries when MAX_ENTRIES is exceeded.
   */
  async set(
    questionEmbedding: number[],
    answer: string,
    graphContentHash: string,
  ): Promise<void> {
    await this.ensureLoaded();
    this.entries.push({ questionEmbedding, answer, graphContentHash, createdAt: Date.now() });

    if (this.entries.length > MAX_ENTRIES) {
      // Sort by createdAt ascending, drop the oldest quarter
      this.entries.sort((a, b) => a.createdAt - b.createdAt);
      this.entries = this.entries.slice(Math.floor(MAX_ENTRIES / 4));
    }

    this.schedulePersist();
  }

  /** Clear all entries and delete the on-disk file. */
  async clear(): Promise<void> {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    this.entries = [];
    this.loaded = true;
    try {
      await writeFile(this.filePath, JSON.stringify([]), "utf8");
    } catch {
      // Best-effort
    }
  }

  /** Return human-readable stats about the cache. */
  async stats(): Promise<SemanticCacheStats> {
    await this.ensureLoaded();
    const oldest =
      this.entries.length > 0
        ? Math.min(...this.entries.map((e) => e.createdAt))
        : null;
    const ageMs = oldest !== null ? Date.now() - oldest : null;
    const ageStr =
      ageMs === null
        ? "n/a"
        : ageMs < 60_000
          ? `${Math.round(ageMs / 1000)}s`
          : ageMs < 3_600_000
            ? `${Math.round(ageMs / 60_000)}m`
            : `${Math.round(ageMs / 3_600_000)}h`;
    return {
      entries: this.entries.length,
      oldestEntryAge: ageStr,
      filePath: this.filePath,
    };
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.entries = parsed as SemanticCacheEntry[];
      }
    } catch {
      // File doesn't exist yet or is corrupt — start empty
      this.entries = [];
    }
  }

  private schedulePersist(): void {
    if (this.writeTimer) clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      void this.persist();
    }, WRITE_DEBOUNCE_MS);
  }

  private async persist(): Promise<void> {
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      await writeFile(this.filePath, JSON.stringify(this.entries), "utf8");
    } catch {
      // Non-fatal — cache is best-effort
    }
  }
}

export function defaultSemanticCachePath(): string {
  return resolve(homedir(), ".codegraph", "cache", "semantic.json");
}

/**
 * Compute a cheap graph content hash from node/edge count stats. A change in any count
 * invalidates all cached answers so stale results are never served.
 */
export function computeGraphContentHash(stats: {
  nodes: Record<string, number>;
  edges: Record<string, number>;
}): string {
  const stable = JSON.stringify({
    n: Object.entries(stats.nodes).sort(),
    e: Object.entries(stats.edges).sort(),
  });
  return createHash("sha1").update(stable).digest("hex");
}

/** Dot-product cosine similarity. Returns 0 when either vector is zero-length. */
function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i] ?? 0;
    const bi = b[i] ?? 0;
    dot += ai * bi;
    magA += ai * ai;
    magB += bi * bi;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}
