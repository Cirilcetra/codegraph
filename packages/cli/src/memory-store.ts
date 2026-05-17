import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/** Machine-local raw storage: transcripts, query log, personal notes. Never committed. */
export function homeMemoryDir(repoId: string): string {
  return path.join(os.homedir(), ".codegraph", "memory", repoId);
}

/** Team-shareable distilled storage inside the repo. Committed to git. */
export function repoMemoryDir(repoPath: string): string {
  return path.join(repoPath, ".codegraph", "memory");
}

/** Path to the MCP query log JSONL file (machine-local, shared across repos). */
export function mcpQueryLogPath(repoId: string): string {
  return path.join(homeMemoryDir(repoId), "mcp-queries.jsonl");
}

// ---------------------------------------------------------------------------
// Memory entry types
// ---------------------------------------------------------------------------

export type MemoryKind = "decision" | "gotcha" | "context" | "personal";

export interface MemoryEntry {
  id: string;
  kind: MemoryKind;
  title: string;
  content: string;
  symbol?: string;
  chatId?: string;
  createdAt: string;
  source: "manual" | "chat" | "decision-file";
}

export interface McpQueryLogEntry {
  ts: string;
  tool: string;
  args: Record<string, unknown>;
  resultSummary: string;
}

// ---------------------------------------------------------------------------
// Write helpers
// ---------------------------------------------------------------------------

/** Append a single MCP query log entry to the JSONL file. */
export async function appendMcpQueryLog(
  repoId: string,
  entry: McpQueryLogEntry,
): Promise<void> {
  const logPath = mcpQueryLogPath(repoId);
  await mkdir(path.dirname(logPath), { recursive: true });
  await appendFile(logPath, `${JSON.stringify(entry)}\n`, "utf8");
}

/**
 * Save a memory entry.
 * - `personal` kind → home dir (never committed).
 * - All other kinds → repo dir (team-shareable, committed).
 */
export async function saveMemoryEntry(
  entry: MemoryEntry,
  opts: { repoPath: string; repoId: string },
): Promise<string> {
  const isPersonal = entry.kind === "personal";
  const baseDir = isPersonal
    ? path.join(homeMemoryDir(opts.repoId), "personal")
    : path.join(repoMemoryDir(opts.repoPath), `${entry.kind}s`);

  await mkdir(baseDir, { recursive: true });

  const slug = slugify(entry.title);
  const filePath = path.join(baseDir, `${slug}.md`);

  const frontmatter = [
    "---",
    `id: ${entry.id}`,
    `kind: ${entry.kind}`,
    `title: "${entry.title.replace(/"/g, '\\"')}"`,
    entry.symbol ? `symbol: ${entry.symbol}` : null,
    entry.chatId ? `chatId: ${entry.chatId}` : null,
    `createdAt: ${entry.createdAt}`,
    `source: ${entry.source}`,
    "---",
  ]
    .filter(Boolean)
    .join("\n");

  await writeFile(filePath, `${frontmatter}\n\n${entry.content}\n`, "utf8");
  return filePath;
}

/** Read all memory entries from both repo and home dirs for a given repo. */
export async function loadMemoryEntries(opts: {
  repoPath: string;
  repoId: string;
  kind?: MemoryKind;
}): Promise<MemoryEntry[]> {
  const entries: MemoryEntry[] = [];

  const dirs: string[] = [];
  // Repo memory (decisions, gotchas, context)
  for (const k of ["decisions", "gotchas", "contexts"] as const) {
    dirs.push(path.join(repoMemoryDir(opts.repoPath), k));
  }
  // Personal home memory
  dirs.push(path.join(homeMemoryDir(opts.repoId), "personal"));

  for (const dir of dirs) {
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      try {
        const raw = await readFile(path.join(dir, file), "utf8");
        const entry = parseMemoryFile(raw);
        if (entry && (!opts.kind || entry.kind === opts.kind)) {
          entries.push(entry);
        }
      } catch {
        // Skip unreadable files
      }
    }
  }

  return entries;
}

/** Read the MCP query log for a repo. */
export async function loadMcpQueryLog(repoId: string): Promise<McpQueryLogEntry[]> {
  const logPath = mcpQueryLogPath(repoId);
  let raw: string;
  try {
    raw = await readFile(logPath, "utf8");
  } catch {
    return [];
  }
  const entries: McpQueryLogEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as McpQueryLogEntry);
    } catch {
      // Skip malformed lines
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

function parseMemoryFile(raw: string): MemoryEntry | null {
  const fmMatch = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!fmMatch) return null;

  const fm = fmMatch[1]!;
  const content = fmMatch[2]!.trim();

  const get = (key: string): string => {
    const m = fm.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
    return m ? m[1]!.trim().replace(/^"(.*)"$/, "$1") : "";
  };

  const kind = get("kind") as MemoryKind;
  if (!["decision", "gotcha", "context", "personal"].includes(kind)) return null;

  const symbolVal = get("symbol");
  const chatIdVal = get("chatId");
  return {
    id: get("id") || crypto.randomUUID(),
    kind,
    title: get("title"),
    content,
    ...(symbolVal ? { symbol: symbolVal } : {}),
    ...(chatIdVal ? { chatId: chatIdVal } : {}),
    createdAt: get("createdAt") || new Date().toISOString(),
    source: (get("source") as MemoryEntry["source"]) || "manual",
  };
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}
