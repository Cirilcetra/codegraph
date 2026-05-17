import path from "node:path";
import { GraphDb, defaultDbPath } from "@codegraph/graph-db";
import { ingestManualMemory } from "@codegraph/ingestion";
import kleur from "kleur";
import { loadConfig } from "../config-store.js";
import { repoIdFromPath } from "../repo-id.js";
import { saveMemoryEntry } from "../memory-store.js";
import { makeSpinner } from "../ui.js";

export interface RememberOptions {
  repoPath: string;
  symbol: string;
  lesson: string;
  kind?: "decision" | "gotcha" | "context";
}

/**
 * Capture an in-session lesson about a symbol. Saves a Memory node in the graph
 * and writes a Markdown file to `.codegraph/memory/contexts/` in the repo.
 */
export async function runRememberCommand(opts: RememberOptions): Promise<void> {
  const config = await loadConfig();
  const absoluteRepo = path.resolve(opts.repoPath);
  const repoId = repoIdFromPath(absoluteRepo);
  const dbPath = config.data.dbPath ?? defaultDbPath();
  const kind = opts.kind ?? "context";

  const graphDb = new GraphDb({ dbPath, embeddingDimension: config.llm.embeddings.dimension });

  const spinner = makeSpinner(`Saving memory about '${opts.symbol}'`).start();
  try {
    await graphDb.connect();
    await graphDb.migrate();

    const memId = await ingestManualMemory({
      repoId,
      symbol: opts.symbol,
      lesson: opts.lesson,
      graphDb,
    });

    // Also persist as a Markdown file for team sharing (non-personal kinds)
    if (kind !== "context" || !opts.lesson.toLowerCase().includes("personal")) {
      await saveMemoryEntry(
        {
          id: memId,
          kind,
          title: opts.lesson.slice(0, 60),
          content: opts.lesson,
          symbol: opts.symbol,
          createdAt: new Date().toISOString(),
          source: "manual",
        },
        { repoPath: absoluteRepo, repoId },
      );
    }

    await graphDb.close();
    spinner.succeed(`Memory saved (id: ${memId.slice(-8)})`);
    console.log(kleur.dim(`  symbol: ${opts.symbol}`));
    console.log(kleur.dim(`  kind:   ${kind}`));
    console.log(kleur.dim(`  lesson: ${opts.lesson.slice(0, 100)}`));
  } catch (err) {
    spinner.fail("Failed to save memory");
    await graphDb.close();
    throw err;
  }
}
