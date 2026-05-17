import path from "node:path";
import { GraphDb, defaultDbPath } from "@codegraph/graph-db";
import { ingestGitHistory } from "@codegraph/ingestion";
import kleur from "kleur";
import { loadConfig } from "../config-store.js";
import { repoIdFromPath } from "../repo-id.js";
import { makeSpinner } from "../ui.js";

export interface HistoryIngestOptions {
  repoPath: string;
  sinceDays?: number;
}

/**
 * Ingest git history for a repository into the graph.
 * Builds Commit and Author nodes, MODIFIED_IN / AUTHORED_BY edges,
 * CO_CHANGED_WITH edges for files that change together in ≥3 commits,
 * and patches churn90d / lastModifiedSha back onto File nodes.
 */
export async function runHistoryIngestCommand(opts: HistoryIngestOptions): Promise<void> {
  const config = await loadConfig();
  const absolutePath = path.resolve(opts.repoPath);
  const repoId = repoIdFromPath(absolutePath);
  const dbPath = config.data.dbPath ?? defaultDbPath();
  const days = opts.sinceDays ?? 90;

  console.log(kleur.dim(`repo:   ${absolutePath}`));
  console.log(kleur.dim(`id:     ${repoId}`));
  console.log(kleur.dim(`since:  ${days} days`));
  console.log();

  const graphDb = new GraphDb({ dbPath, embeddingDimension: config.llm.embeddings.dimension });

  const spinner = makeSpinner("Opening graph").start();
  try {
    await graphDb.connect();
    await graphDb.migrate();
    spinner.succeed("Graph ready");
  } catch (err) {
    spinner.fail("Failed to open graph");
    throw err;
  }

  const historySpinner = makeSpinner(`Ingesting git history (last ${days} days)`).start();
  try {
    const result = await ingestGitHistory({
      repoPath: absolutePath,
      repoId,
      graphDb,
      sinceDays: days,
    });
    await graphDb.close();
    historySpinner.succeed("Git history ingested");
    console.log();
    console.log(
      kleur.green().bold(
        `✓ ${result.commits} commits, ${result.authors} authors, ${result.modifiedEdges} MODIFIED_IN edges, ${result.coChangeEdges} CO_CHANGED_WITH edges`,
      ),
    );
    console.log(kleur.dim(`  churn patched on ${result.churnPatched} files`));
  } catch (err) {
    historySpinner.fail("Git history ingestion failed");
    await graphDb.close();
    throw err;
  }
}
