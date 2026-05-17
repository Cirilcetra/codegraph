import { writeFile } from "node:fs/promises";
import path from "node:path";
import { GraphDb, defaultDbPath } from "@codegraph/graph-db";
import { createLlmRouter } from "@codegraph/llm-router";
import kleur from "kleur";
import { loadConfig } from "../config-store.js";
import { repoIdFromPath } from "../repo-id.js";
import { makeSpinner } from "../ui.js";

export interface GenerateAgentsMdOptions {
  repoPath: string;
  /** Output file path. Defaults to `<repoPath>/AGENTS.md`. */
  output?: string;
  /** Skip writing the file and print to stdout instead. */
  dryRun?: boolean;
}

interface RouteRow {
  method: string;
  routePath: string;
  framework: string;
  path: string;
}

interface SymbolRow {
  name: string;
  kind: string;
  path: string;
  fanIn: number;
}

interface FeatureRow {
  name: string;
  purpose: string;
  memberCount: number;
}

/**
 * Synthesizes an AGENTS.md file from the indexed graph — top features, entry points,
 * and API routes — using the configured LLM for prose generation.
 */
export async function runGenerateAgentsMdCommand(
  opts: GenerateAgentsMdOptions,
): Promise<void> {
  const config = await loadConfig();
  const absolutePath = path.resolve(opts.repoPath);
  const repoId = repoIdFromPath(absolutePath);
  const dbPath = config.data.dbPath ?? defaultDbPath();
  const outputPath = opts.output
    ? path.resolve(opts.output)
    : path.join(absolutePath, "AGENTS.md");

  const graphDb = new GraphDb({
    dbPath,
    embeddingDimension: config.llm.embeddings.dimension,
  });

  const dbSpinner = makeSpinner("Opening graph").start();
  try {
    await graphDb.connect();
    await graphDb.migrate();
    dbSpinner.succeed("Graph ready");
  } catch (err) {
    dbSpinner.fail("Failed to open graph");
    throw err;
  }

  const router = await createLlmRouter({ config: config.llm });

  const querySpinner = makeSpinner("Querying graph for project structure").start();

  let features: FeatureRow[] = [];
  let entryPoints: SymbolRow[] = [];
  let routes: RouteRow[] = [];

  try {
    // Top features
    const featureResult = await graphDb.query<{
      name: string;
      purpose: string;
      memberCount: number;
    }>(
      `MATCH (f:Symbol {kind: "Feature", repoId: $repoId})
       OPTIONAL MATCH (s:Symbol)-[:BELONGS_TO_FEATURE]->(f)
       WHERE s.kind <> 'Feature' AND s.kind <> 'Document'
       RETURN f.name AS name, f.featurePurpose AS purpose,
              count(s) AS memberCount
       ORDER BY memberCount DESC
       LIMIT 10`,
      { repoId },
    );
    features = featureResult.data.map((r) => ({
      name: r.name,
      purpose: r.purpose,
      memberCount: Number(r.memberCount),
    }));

    // Top entry points — non-test symbols with highest fanIn
    const epResult = await graphDb.query<SymbolRow>(
      `MATCH (s:Symbol)
       WHERE s.repoId = $repoId
         AND s.kind <> 'File'
         AND s.kind <> 'Document'
         AND s.kind <> 'Feature'
         AND s.isTest = false
         AND s.fanIn > 0
       RETURN s.name AS name, s.kind AS kind, s.path AS path, s.fanIn AS fanIn
       ORDER BY s.fanIn DESC
       LIMIT 12`,
      { repoId },
    );
    entryPoints = epResult.data.map((r) => ({
      name: r.name,
      kind: r.kind,
      path: r.path,
      fanIn: Number(r.fanIn),
    }));

    // API routes
    const routeResult = await graphDb.query<RouteRow>(
      `MATCH (r:Symbol {kind: "Route", repoId: $repoId})
       RETURN r.method AS method, r.routePath AS routePath,
              r.framework AS framework, r.path AS path
       ORDER BY r.routePath
       LIMIT 30`,
      { repoId },
    );
    routes = routeResult.data;
  } finally {
    querySpinner.stop();
  }

  await graphDb.close();

  // Build the context summary for the LLM
  const featureSection =
    features.length > 0
      ? features
          .map((f) => `- **${f.name}** (${f.memberCount} symbols): ${f.purpose}`)
          .join("\n")
      : "No feature clusters found. Re-index with `--with-features` to generate them.";

  const entrySection =
    entryPoints.length > 0
      ? entryPoints.map((e) => `- \`${e.name}\` (${e.kind}) — ${e.path}`).join("\n")
      : "No entry points found.";

  const routeSection =
    routes.length > 0
      ? routes.map((r) => `- \`${r.method} ${r.routePath}\` — ${r.path}`).join("\n")
      : "No API routes detected.";

  const genSpinner = makeSpinner("Generating AGENTS.md with LLM").start();

  let agentsMd: string;
  try {
    agentsMd = await router.generate({
      system: [
        "You are a technical writer generating an AGENTS.md file for an AI coding agent.",
        "AGENTS.md tells an AI assistant (like Claude Code or Cursor) about the project's",
        "architecture, features, and key entry points so it can navigate the codebase",
        "intelligently without needing to re-read everything each session.",
        "",
        "Write in clear, concise technical prose. Use markdown headers. Keep it under 600 words.",
        "Do NOT include placeholder text or TODO comments.",
      ].join("\n"),
      messages: [
        {
          role: "user",
          content: [
            "Generate an AGENTS.md for this project based on the following graph data.",
            "",
            "## Feature Clusters",
            featureSection,
            "",
            "## Top Entry Points (highest call/import fanIn)",
            entrySection,
            "",
            "## API Routes",
            routeSection,
            "",
            "Generate AGENTS.md now:",
          ].join("\n"),
        },
      ],
      maxTokens: 1200,
      temperature: 0.4,
    });
    genSpinner.succeed("Generated");
  } catch (err) {
    genSpinner.fail("LLM generation failed");
    throw err;
  }

  if (opts.dryRun) {
    console.log("\n" + agentsMd);
    return;
  }

  await writeFile(outputPath, agentsMd, "utf8");
  console.log(kleur.green().bold(`✓ Written to ${outputPath}`));
}
