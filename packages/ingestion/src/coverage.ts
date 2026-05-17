import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { GraphDb, UpsertEdgeInput } from "@codegraph/graph-db";
import { makeNodeId } from "@codegraph/shared";

export interface CoverageOptions {
  /** Absolute path to a coverage file (lcov.info, coverage-summary.json, etc.). */
  coveragePath: string;
  repoId: string;
  repoPath: string;
  graphDb: GraphDb;
}

export interface CoverageResult {
  filesProcessed: number;
  symbolsPatched: number;
  coveredByEdges: number;
}

/**
 * Ingest a coverage report into the graph. Supports:
 *   - lcov.info / lcov-format files
 *   - coverage-summary.json (Jest/nyc summary format)
 *   - coverage-final.json (nyc/v8 detailed format)
 *   - cobertura.xml (Maven/Python coverage)
 *
 * For each source file in the report, computes a `coveragePct` (0–100) and:
 *   - Patches `coveragePct` onto every Symbol node whose `path` matches.
 *   - Creates `COVERED_BY` edges from non-File symbols to the test-file node
 *     when a test file with matching path exists in the graph.
 */
export async function ingestCoverage(opts: CoverageOptions): Promise<CoverageResult> {
  const raw = await readFile(opts.coveragePath, "utf8");
  const name = basename(opts.coveragePath);

  let fileCoverage: Map<string, number>;
  if (name.endsWith(".xml")) {
    fileCoverage = parseCoberturaXml(raw);
  } else if (name === "coverage-summary.json") {
    fileCoverage = parseSummaryJson(raw);
  } else if (name === "coverage-final.json") {
    fileCoverage = parseFinalJson(raw);
  } else {
    fileCoverage = parseLcov(raw);
  }

  if (fileCoverage.size === 0) {
    return { filesProcessed: 0, symbolsPatched: 0, coveredByEdges: 0 };
  }

  // Load all Symbol nodes for this repo (path + id + kind + lineStart + lineEnd)
  const symbolRows = await opts.graphDb.query<{
    id: string;
    path: string;
    kind: string;
  }>(
    "MATCH (n:Symbol) WHERE n.repoId = $repoId RETURN n.id AS id, n.path AS path, n.kind AS kind",
    { repoId: opts.repoId },
  );

  // Group symbols by path
  const symbolsByPath = new Map<string, Array<{ id: string; kind: string }>>();
  for (const row of symbolRows.data) {
    const bucket = symbolsByPath.get(row.path) ?? [];
    bucket.push({ id: row.id, kind: row.kind });
    symbolsByPath.set(row.path, bucket);
  }

  const patches: Array<{ id: string; coveragePct: number }> = [];
  const edges: UpsertEdgeInput[] = [];

  // For COVERED_BY edges, look for test file nodes
  const testFileRows = await opts.graphDb.query<{ id: string; path: string }>(
    "MATCH (n:Symbol) WHERE n.repoId = $repoId AND n.kind = 'File' AND n.isTest = true RETURN n.id AS id, n.path AS path",
    { repoId: opts.repoId },
  );
  const testFileByPath = new Map<string, string>(testFileRows.data.map((r) => [r.path, r.id]));

  let filesProcessed = 0;
  for (const [filePath, pct] of fileCoverage) {
    // Normalize: coverage paths may be absolute or relative
    const normalized = normalizePath(filePath, opts.repoPath);
    const symbols = symbolsByPath.get(normalized);
    if (!symbols || symbols.length === 0) continue;

    filesProcessed++;
    for (const sym of symbols) {
      patches.push({ id: sym.id, coveragePct: Math.round(pct) });
    }

    // Create COVERED_BY edges from non-File symbols to corresponding test file nodes
    const testFileId = findTestFileFor(normalized, testFileByPath);
    if (testFileId) {
      for (const sym of symbols) {
        if (sym.kind !== "File") {
          edges.push({ kind: "COVERED_BY", fromId: sym.id, toId: testFileId });
        }
      }
    }
  }

  if (patches.length > 0) await opts.graphDb.patchNodes(patches);
  if (edges.length > 0) await opts.graphDb.upsertEdges(edges);

  return {
    filesProcessed,
    symbolsPatched: patches.length,
    coveredByEdges: edges.length,
  };
}

// ---------------------------------------------------------------------------
// Coverage format parsers
// ---------------------------------------------------------------------------

/** Parse lcov.info format. Returns path → line-coverage-pct (0–100). */
function parseLcov(raw: string): Map<string, number> {
  const result = new Map<string, number>();
  let currentFile = "";
  let linesFound = 0;
  let linesHit = 0;

  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (t.startsWith("SF:")) {
      currentFile = t.slice(3);
      linesFound = 0;
      linesHit = 0;
    } else if (t.startsWith("LF:")) {
      linesFound = Number(t.slice(3));
    } else if (t.startsWith("LH:")) {
      linesHit = Number(t.slice(3));
    } else if (t === "end_of_record" && currentFile) {
      result.set(currentFile, linesFound > 0 ? (linesHit / linesFound) * 100 : 100);
      currentFile = "";
    }
  }
  return result;
}

/** Parse Jest/nyc coverage-summary.json. */
function parseSummaryJson(raw: string): Map<string, number> {
  const result = new Map<string, number>();
  const data = JSON.parse(raw) as Record<
    string,
    { lines?: { pct?: number }; statements?: { pct?: number } }
  >;
  for (const [filePath, stats] of Object.entries(data)) {
    if (filePath === "total") continue;
    const pct = stats.lines?.pct ?? stats.statements?.pct ?? 0;
    result.set(filePath, pct);
  }
  return result;
}

/** Parse nyc coverage-final.json (per-file statement/function maps). */
function parseFinalJson(raw: string): Map<string, number> {
  const result = new Map<string, number>();
  const data = JSON.parse(raw) as Record<
    string,
    { s: Record<string, number>; statementMap: Record<string, unknown> }
  >;
  for (const [filePath, info] of Object.entries(data)) {
    const stmts = Object.values(info.s ?? {});
    if (stmts.length === 0) {
      result.set(filePath, 100);
      continue;
    }
    const hit = stmts.filter((v) => v > 0).length;
    result.set(filePath, (hit / stmts.length) * 100);
  }
  return result;
}

/** Parse Cobertura XML (Java/Python coverage). Minimal hand-rolled parser. */
function parseCoberturaXml(raw: string): Map<string, number> {
  const result = new Map<string, number>();
  const classPattern = /<class[^>]*filename="([^"]+)"[^>]*line-rate="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = classPattern.exec(raw)) !== null) {
    const filePath = m[1]!;
    const rate = parseFloat(m[2]!);
    result.set(filePath, isNaN(rate) ? 0 : rate * 100);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Strip the repoPath prefix and leading slash to get a relative path. */
function normalizePath(filePath: string, repoPath: string): string {
  const normalized = filePath.startsWith(repoPath)
    ? filePath.slice(repoPath.length).replace(/^\//, "")
    : filePath.replace(/^\//, "");
  return normalized;
}

/** Find a test file in the graph that plausibly covers the given source file. */
function findTestFileFor(
  sourcePath: string,
  testFiles: Map<string, string>,
): string | null {
  // Simple heuristic: test file for "src/foo/bar.ts" might be "src/foo/bar.test.ts",
  // "tests/foo/bar.test.ts", "__tests__/bar.test.ts", etc.
  const base = basename(sourcePath).replace(/\.(ts|tsx|js|jsx|py)$/, "");
  for (const [testPath, testId] of testFiles) {
    if (testPath.includes(base)) return testId;
  }
  return null;
}

/** Build a stable node ID for a synthetic "coverage file" node. */
export function makeCoverageFileId(repoId: string, coveragePath: string): string {
  return makeNodeId({ repoId, kind: "File", path: coveragePath, name: basename(coveragePath) });
}
