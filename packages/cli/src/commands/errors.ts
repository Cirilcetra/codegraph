import path from "node:path";
import { GraphDb, defaultDbPath } from "@codegraph/graph-db";
import { ingestSentryErrors } from "@codegraph/ingestion";
import kleur from "kleur";
import { loadConfig } from "../config-store.js";
import { repoIdFromPath } from "../repo-id.js";
import { makeSpinner } from "../ui.js";

export interface ErrorsIngestOptions {
  repoPath: string;
  /** Ingest from the Sentry API. Requires SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT. */
  sentry?: boolean;
  /** Path to a local JSON file exported from Sentry (alternative to live API). */
  file?: string;
  lookbackDays?: number;
}

/**
 * Ingest production error data from Sentry (live API or exported JSON) and write
 * errorCount7d + ERRORED_IN edges into the graph.
 */
export async function runErrorsIngestCommand(opts: ErrorsIngestOptions): Promise<void> {
  const config = await loadConfig();
  const absoluteRepo = path.resolve(opts.repoPath);
  const repoId = repoIdFromPath(absoluteRepo);
  const dbPath = config.data.dbPath ?? defaultDbPath();
  const days = opts.lookbackDays ?? 7;

  if (!opts.sentry && !opts.file) {
    console.error(
      kleur.red("Specify --sentry (live API) or --file <path> (local JSON export)."),
    );
    process.exit(1);
  }

  console.log(kleur.dim(`repo:    ${absoluteRepo}`));
  console.log(kleur.dim(`source:  ${opts.sentry ? "Sentry API" : opts.file}`));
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

  const ingestSpinner = makeSpinner("Ingesting error data").start();
  try {
    const result = await ingestSentryErrors({
      repoId,
      graphDb,
      lookbackDays: days,
      // Credentials are read from env vars by the adapter
    });
    await graphDb.close();

    if (result.issues === 0) {
      ingestSpinner.warn(
        "No issues fetched. Check SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT environment variables.",
      );
    } else {
      ingestSpinner.succeed("Error data ingested");
      console.log();
      console.log(
        kleur.green().bold(
          `✓ ${result.issues} issues, ${result.symbolsPatched} symbols patched, ${result.erroredInEdges} ERRORED_IN edges`,
        ),
      );
    }
  } catch (err) {
    ingestSpinner.fail("Error ingestion failed");
    await graphDb.close();
    throw err;
  }
}
