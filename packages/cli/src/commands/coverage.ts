import path from "node:path";
import { GraphDb, defaultDbPath } from "@codegraph/graph-db";
import { ingestCoverage } from "@codegraph/ingestion";
import kleur from "kleur";
import { loadConfig } from "../config-store.js";
import { repoIdFromPath } from "../repo-id.js";
import { makeSpinner } from "../ui.js";

export interface CoverageIngestOptions {
  repoPath: string;
  coveragePath: string;
}

/**
 * Parse a coverage report (lcov, coverage-summary.json, coverage-final.json,
 * cobertura.xml) and write coveragePct + COVERED_BY edges into the graph.
 */
export async function runCoverageIngestCommand(opts: CoverageIngestOptions): Promise<void> {
  const config = await loadConfig();
  const absoluteRepo = path.resolve(opts.repoPath);
  const absoluteCoverage = path.resolve(opts.coveragePath);
  const repoId = repoIdFromPath(absoluteRepo);
  const dbPath = config.data.dbPath ?? defaultDbPath();

  console.log(kleur.dim(`repo:     ${absoluteRepo}`));
  console.log(kleur.dim(`coverage: ${absoluteCoverage}`));
  console.log();

  const graphDb = new GraphDb({ dbPath, embeddingDimension: config.llm.embeddings.dimension });

  const connectSpinner = makeSpinner("Opening graph").start();
  try {
    await graphDb.connect();
    await graphDb.migrate();
    connectSpinner.succeed("Graph ready");
  } catch (err) {
    connectSpinner.fail("Failed to open graph");
    throw err;
  }

  const ingestSpinner = makeSpinner("Ingesting coverage data").start();
  try {
    const result = await ingestCoverage({
      coveragePath: absoluteCoverage,
      repoId,
      repoPath: absoluteRepo,
      graphDb,
    });
    await graphDb.close();
    ingestSpinner.succeed("Coverage data ingested");
    console.log();
    console.log(
      kleur.green().bold(
        `✓ ${result.filesProcessed} files, ${result.symbolsPatched} symbols patched, ${result.coveredByEdges} COVERED_BY edges`,
      ),
    );
  } catch (err) {
    ingestSpinner.fail("Coverage ingestion failed");
    await graphDb.close();
    throw err;
  }
}
