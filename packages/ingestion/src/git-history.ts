import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GraphDb, UpsertEdgeInput, UpsertNodeInput } from "@codegraph/graph-db";
import { makeNodeId } from "@codegraph/shared";

const execFileAsync = promisify(execFile);

export interface GitHistoryOptions {
  repoPath: string;
  repoId: string;
  graphDb: GraphDb;
  /** Number of days of history to ingest. Defaults to 90. */
  sinceDays?: number;
}

export interface GitHistoryResult {
  commits: number;
  authors: number;
  modifiedEdges: number;
  authoredByEdges: number;
  coChangeEdges: number;
  churnPatched: number;
}

interface ParsedCommit {
  sha: string;
  authorEmail: string;
  committedAt: number;
  message: string;
  files: string[];
}

/**
 * Ingest git history for a repository. Builds Commit and Author nodes,
 * creates MODIFIED_IN edges from File nodes to Commit nodes, AUTHORED_BY edges
 * from Commit to Author, and CO_CHANGED_WITH edges between Files that appear
 * together in ≥3 commits within the time window.
 *
 * Also writes back `churn90d` (commit count touching the file) and
 * `lastModifiedSha` to each File symbol node.
 */
export async function ingestGitHistory(opts: GitHistoryOptions): Promise<GitHistoryResult> {
  const days = opts.sinceDays ?? 90;
  const since = new Date();
  since.setDate(since.getDate() - days);
  const sinceIso = since.toISOString().split("T")[0]; // YYYY-MM-DD

  // --diff-filter=ACMRD includes Added, Copied, Modified, Renamed, Deleted files.
  let stdout: string;
  try {
    const result = await execFileAsync(
      "git",
      [
        "log",
        `--since=${sinceIso}`,
        "--format=%H|%ae|%at|%s",
        "--numstat",
        "--diff-filter=ACMRD",
      ],
      { cwd: opts.repoPath, maxBuffer: 50 * 1024 * 1024 },
    );
    stdout = result.stdout;
  } catch {
    // Not a git repo or git not installed — skip gracefully.
    return { commits: 0, authors: 0, modifiedEdges: 0, authoredByEdges: 0, coChangeEdges: 0, churnPatched: 0 };
  }

  const commits = parseGitLog(stdout);
  if (commits.size === 0) {
    return { commits: 0, authors: 0, modifiedEdges: 0, authoredByEdges: 0, coChangeEdges: 0, churnPatched: 0 };
  }

  // Load all existing File node IDs for this repo — avoids N+1 queries.
  const fileRows = await opts.graphDb.query<{ id: string; path: string }>(
    "MATCH (n:Symbol) WHERE n.repoId = $repoId AND n.kind = 'File' RETURN n.id AS id, n.path AS path",
    { repoId: opts.repoId },
  );
  const pathToId = new Map<string, string>(
    fileRows.data.map((r) => [r.path, r.id]),
  );

  // Collect unique authors
  const authorEmails = new Set<string>();
  for (const c of commits.values()) authorEmails.add(c.authorEmail);

  // Build Commit nodes
  const commitNodes: UpsertNodeInput[] = [];
  for (const [sha, commit] of commits) {
    commitNodes.push({
      id: makeNodeId({ repoId: opts.repoId, kind: "Commit", path: sha, name: sha }),
      kind: "Commit",
      repoId: opts.repoId,
      name: sha.slice(0, 8),
      path: sha,
      lineStart: 0,
      lineEnd: 0,
      sha,
      authorEmail: commit.authorEmail,
      committedAt: commit.committedAt,
      leadingComment: commit.message,
    });
  }

  // Build Author nodes
  const authorNodes: UpsertNodeInput[] = [];
  for (const email of authorEmails) {
    authorNodes.push({
      id: makeNodeId({ repoId: opts.repoId, kind: "Author", path: email, name: email }),
      kind: "Author",
      repoId: opts.repoId,
      name: email,
      path: email,
      lineStart: 0,
      lineEnd: 0,
      authorEmail: email,
    });
  }

  if (commitNodes.length > 0) await opts.graphDb.upsertNodes(commitNodes);
  if (authorNodes.length > 0) await opts.graphDb.upsertNodes(authorNodes);

  // Build edges
  const edges: UpsertEdgeInput[] = [];

  for (const [sha, commit] of commits) {
    const commitId = makeNodeId({ repoId: opts.repoId, kind: "Commit", path: sha, name: sha });
    const authorId = makeNodeId({
      repoId: opts.repoId,
      kind: "Author",
      path: commit.authorEmail,
      name: commit.authorEmail,
    });

    // AUTHORED_BY: Commit → Author
    edges.push({ kind: "AUTHORED_BY", fromId: commitId, toId: authorId });

    // MODIFIED_IN: File → Commit
    for (const filePath of commit.files) {
      const fileId = pathToId.get(filePath);
      if (fileId) {
        edges.push({ kind: "MODIFIED_IN", fromId: fileId, toId: commitId });
      }
    }
  }

  // CO_CHANGED_WITH: count per-commit co-occurrences
  const coChangeCounts = new Map<string, number>();
  for (const commit of commits.values()) {
    const files = commit.files.filter((f) => pathToId.has(f));
    for (let i = 0; i < files.length; i++) {
      for (let j = i + 1; j < files.length; j++) {
        const a = files[i]!;
        const b = files[j]!;
        const key = a < b ? `${a}\0${b}` : `${b}\0${a}`;
        coChangeCounts.set(key, (coChangeCounts.get(key) ?? 0) + 1);
      }
    }
  }

  let coChangeEdges = 0;
  for (const [key, count] of coChangeCounts) {
    if (count < 3) continue;
    const sep = key.indexOf("\0");
    const pathA = key.slice(0, sep);
    const pathB = key.slice(sep + 1);
    const idA = pathToId.get(pathA);
    const idB = pathToId.get(pathB);
    if (idA && idB) {
      edges.push({ kind: "CO_CHANGED_WITH", fromId: idA, toId: idB, strength: count });
      coChangeEdges++;
    }
  }

  if (edges.length > 0) await opts.graphDb.upsertEdges(edges);

  // Patch churn90d + lastModifiedSha onto File (and all) Symbol nodes per file path
  const fileChurn = new Map<string, { count: number; lastSha: string; lastTs: number }>();
  for (const [sha, commit] of commits) {
    for (const filePath of commit.files) {
      const cur = fileChurn.get(filePath);
      if (!cur || commit.committedAt > cur.lastTs) {
        fileChurn.set(filePath, {
          count: (cur?.count ?? 0) + 1,
          lastSha: sha,
          lastTs: commit.committedAt,
        });
      } else {
        fileChurn.set(filePath, { ...cur, count: cur.count + 1 });
      }
    }
  }

  const patches: Array<{ id: string; churn90d: number; lastModifiedSha: string }> = [];
  for (const [filePath, info] of fileChurn) {
    const fileId = pathToId.get(filePath);
    if (fileId) {
      patches.push({ id: fileId, churn90d: info.count, lastModifiedSha: info.lastSha });
    }
  }
  if (patches.length > 0) await opts.graphDb.patchNodes(patches);

  return {
    commits: commits.size,
    authors: authorEmails.size,
    modifiedEdges: edges.filter((e) => e.kind === "MODIFIED_IN").length,
    authoredByEdges: edges.filter((e) => e.kind === "AUTHORED_BY").length,
    coChangeEdges,
    churnPatched: patches.length,
  };
}

/**
 * Parse `git log --format="%H|%ae|%at|%s" --numstat` output into a map of
 * sha → ParsedCommit. Empty lines between records are tolerated.
 */
function parseGitLog(raw: string): Map<string, ParsedCommit> {
  const commits = new Map<string, ParsedCommit>();
  let current: ParsedCommit | null = null;

  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;

    // Commit header: 40-hex | email | unix-ts | subject
    const headerMatch = line.match(/^([0-9a-f]{40})\|([^|]*)\|(\d+)\|(.*)$/);
    if (headerMatch) {
      current = {
        sha: headerMatch[1]!,
        authorEmail: headerMatch[2]!,
        committedAt: Number(headerMatch[3]),
        message: headerMatch[4] ?? "",
        files: [],
      };
      commits.set(current.sha, current);
      continue;
    }

    if (!current) continue;

    // numstat line: "N\tM\tpath" or "N\tM\t{oldpath => newpath}"
    const numstatMatch = line.match(/^\d+\t\d+\t(.+)$/);
    if (numstatMatch) {
      let filePath = numstatMatch[1]!;
      // Handle rename notation: "src/{old => new}/file.ts"
      filePath = filePath.replace(/\{[^}]* => ([^}]*)\}/, "$1").replace(/\/+/g, "/");
      current.files.push(filePath);
    }
  }

  return commits;
}
