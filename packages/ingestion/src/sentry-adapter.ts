import type { GraphDb, UpsertEdgeInput } from "@codegraph/graph-db";
import { makeNodeId } from "@codegraph/shared";

export interface SentryAdapterOptions {
  repoId: string;
  graphDb: GraphDb;
  /**
   * Sentry API auth token (Bearer). Provide via SENTRY_AUTH_TOKEN env var or directly.
   * If omitted the adapter is a no-op.
   */
  authToken?: string;
  /** Sentry organization slug. */
  org?: string;
  /** Sentry project slug. */
  project?: string;
  /** Number of days to look back. Defaults to 7. */
  lookbackDays?: number;
}

export interface SentryResult {
  issues: number;
  symbolsPatched: number;
  erroredInEdges: number;
}

interface SentryIssue {
  id: string;
  title: string;
  culprit: string;
  lastSeen: string;
  count: string;
  metadata?: { filename?: string; function?: string; lineno?: number };
  stacktrace?: { frames?: SentryFrame[] };
}

interface SentryFrame {
  filename?: string;
  function?: string;
  lineno?: number;
  in_app?: boolean;
}

/**
 * Fetch recent Sentry issues, map stack frames to Symbol nodes, and write
 * `errorCount7d` back onto matching symbols plus ERRORED_IN edges.
 *
 * Degrades gracefully when credentials are missing or the API is unreachable.
 */
export async function ingestSentryErrors(opts: SentryAdapterOptions): Promise<SentryResult> {
  const token = opts.authToken ?? process.env.SENTRY_AUTH_TOKEN;
  const org = opts.org ?? process.env.SENTRY_ORG;
  const project = opts.project ?? process.env.SENTRY_PROJECT;

  if (!token || !org || !project) {
    return { issues: 0, symbolsPatched: 0, erroredInEdges: 0 };
  }

  const days = opts.lookbackDays ?? 7;
  const since = new Date();
  since.setDate(since.getDate() - days);

  let issues: SentryIssue[];
  try {
    issues = await fetchSentryIssues({ token, org, project, since });
  } catch {
    return { issues: 0, symbolsPatched: 0, erroredInEdges: 0 };
  }

  if (issues.length === 0) return { issues: 0, symbolsPatched: 0, erroredInEdges: 0 };

  // Load all Symbol nodes for efficient lookup
  const symbolRows = await opts.graphDb.query<{
    id: string;
    path: string;
    name: string;
    lineStart: number;
    lineEnd: number;
  }>(
    `MATCH (n:Symbol) WHERE n.repoId = $repoId AND n.kind <> 'File' AND n.kind <> 'Commit' AND n.kind <> 'Author' AND n.kind <> 'Memory'
     RETURN n.id AS id, n.path AS path, n.name AS name, n.lineStart AS lineStart, n.lineEnd AS lineEnd`,
    { repoId: opts.repoId },
  );

  // Index symbols by path for fast lookup
  const symbolsByPath = new Map<
    string,
    Array<{ id: string; name: string; lineStart: number; lineEnd: number }>
  >();
  for (const row of symbolRows.data) {
    const bucket = symbolsByPath.get(row.path) ?? [];
    bucket.push(row);
    symbolsByPath.set(row.path, bucket);
  }

  // Count errors per symbol
  const errorCounts = new Map<string, number>();
  const edges: UpsertEdgeInput[] = [];

  for (const issue of issues) {
    const count = parseInt(issue.count, 10) || 1;
    const frames = extractFrames(issue);

    for (const frame of frames) {
      if (!frame.filename) continue;
      const normalized = frame.filename.replace(/^\//, "");
      const candidates = symbolsByPath.get(normalized) ?? [];

      for (const sym of candidates) {
        // Match by function name or line range
        const lineMatch =
          frame.lineno !== undefined &&
          frame.lineno >= sym.lineStart &&
          frame.lineno <= sym.lineEnd;
        const nameMatch = frame.function && sym.name === frame.function;

        if (lineMatch || nameMatch) {
          errorCounts.set(sym.id, (errorCounts.get(sym.id) ?? 0) + count);

          // ERRORED_IN: Symbol → the Sentry "commit" placeholder
          // We create a synthetic Commit-kind node keyed by issue ID to represent the error event.
          const errorNodeId = makeNodeId({
            repoId: opts.repoId,
            kind: "Commit",
            path: `sentry:${issue.id}`,
            name: `sentry:${issue.id}`,
          });
          edges.push({ kind: "ERRORED_IN", fromId: sym.id, toId: errorNodeId });
        }
      }
    }
  }

  // Create synthetic "Sentry error" nodes for each unique issue referenced by edges
  const sentryNodeIds = new Set(edges.map((e) => e.toId));
  if (sentryNodeIds.size > 0) {
    const sentryNodes = issues
      .filter((issue) => {
        const id = makeNodeId({
          repoId: opts.repoId,
          kind: "Commit",
          path: `sentry:${issue.id}`,
          name: `sentry:${issue.id}`,
        });
        return sentryNodeIds.has(id);
      })
      .map((issue) => ({
        id: makeNodeId({
          repoId: opts.repoId,
          kind: "Commit",
          path: `sentry:${issue.id}`,
          name: `sentry:${issue.id}`,
        }),
        kind: "Commit" as const,
        repoId: opts.repoId,
        name: issue.title.slice(0, 80),
        path: `sentry:${issue.id}`,
        lineStart: 0,
        lineEnd: 0,
        sha: `sentry:${issue.id}`,
        leadingComment: issue.title,
      }));
    if (sentryNodes.length > 0) await opts.graphDb.upsertNodes(sentryNodes);
  }

  if (edges.length > 0) await opts.graphDb.upsertEdges(edges);

  // Patch errorCount7d onto matched symbols
  const patches = Array.from(errorCounts.entries()).map(([id, errorCount7d]) => ({
    id,
    errorCount7d,
  }));
  if (patches.length > 0) await opts.graphDb.patchNodes(patches);

  return {
    issues: issues.length,
    symbolsPatched: patches.length,
    erroredInEdges: edges.length,
  };
}

async function fetchSentryIssues(opts: {
  token: string;
  org: string;
  project: string;
  since: Date;
}): Promise<SentryIssue[]> {
  const url = `https://sentry.io/api/0/projects/${opts.org}/${opts.project}/issues/?query=is:unresolved&start=${opts.since.toISOString()}&limit=100`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${opts.token}` },
  });
  if (!res.ok) {
    throw new Error(`Sentry API error ${res.status}: ${await res.text()}`);
  }
  return res.json() as Promise<SentryIssue[]>;
}

function extractFrames(issue: SentryIssue): SentryFrame[] {
  const frames: SentryFrame[] = [];
  const rawFrames = issue.stacktrace?.frames;
  if (rawFrames) {
    frames.push(...rawFrames.filter((f) => f.in_app !== false));
  }
  // Fallback to culprit metadata
  if (frames.length === 0 && issue.metadata?.filename) {
    const frame: SentryFrame = { filename: issue.metadata.filename };
    if (issue.metadata.function !== undefined) frame.function = issue.metadata.function;
    if (issue.metadata.lineno !== undefined) frame.lineno = issue.metadata.lineno;
    frames.push(frame);
  }
  return frames;
}
