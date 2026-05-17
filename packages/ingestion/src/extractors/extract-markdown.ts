import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import type { GraphNode } from "@codegraph/shared";
import { makeNodeId } from "@codegraph/shared";

interface MarkdownSection {
  headingLevel: number;
  headingText: string;
  headingPath: string;
  lineStart: number;
  lineEnd: number;
  content: string;
}

/**
 * Split markdown source into sections, one per heading.
 * Returns an empty array if there are no headings (caller handles the no-heading case).
 */
function parseMarkdownSections(source: string): MarkdownSection[] {
  const lines = source.split("\n");
  const sections: MarkdownSection[] = [];
  // headingStack[i] = text of the last heading seen at level (i+1)
  const headingStack: string[] = [];

  let current: MarkdownSection | null = null;
  let contentLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const match = line.match(/^(#{1,6})\s+(.+)$/);

    if (match) {
      if (current) {
        current.content = contentLines.join("\n").trim();
        current.lineEnd = i;
        sections.push(current);
        contentLines = [];
      }

      const level = match[1]!.length;
      const text = match[2]!.trim();

      // Truncate stack to current level and set
      headingStack.length = level;
      headingStack[level - 1] = text;
      const headingPath = headingStack.slice(0, level).filter(Boolean).join(" > ");

      current = {
        headingLevel: level,
        headingText: text,
        headingPath,
        lineStart: i + 1,
        lineEnd: lines.length,
        content: "",
      };
    } else if (current) {
      contentLines.push(line);
    }
  }

  if (current) {
    current.content = contentLines.join("\n").trim();
    current.lineEnd = lines.length;
    sections.push(current);
  }

  return sections;
}

/**
 * Extract symbol name / file path references from a markdown text block.
 * Returns deduped strings — the doc-linker resolves them against the symbol table.
 */
export function extractCodeRefs(text: string): string[] {
  const refs = new Set<string>();

  // `symbolName` — backtick inline code
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const ref = (m[1] ?? "").trim();
    // Keep identifiers and file paths; skip shell prefixes, spaces, very long strings
    if (ref && ref.length < 80 && !ref.startsWith("$") && !ref.includes(" ")) {
      refs.add(ref);
    }
  }

  // [text](path/to/file.ts) markdown links pointing to source files
  for (const m of text.matchAll(/\[.*?\]\(([^)#\s]+)\)/g)) {
    const href = (m[1] ?? "").trim();
    if (href && /\.(ts|tsx|js|jsx|py)$/.test(href) && !href.startsWith("http")) {
      refs.add(href);
    }
  }

  return [...refs];
}

function inferDocType(filePath: string): string {
  const name = basename(filePath).toLowerCase();
  if (/^readme/.test(name)) return "readme";
  if (/^changelog|^history|^releases/.test(name)) return "changelog";
  if (/^contributing/.test(name)) return "contributing";
  if (/^agents/.test(name)) return "agents";
  if (/\/(docs?|documentation)\//.test(filePath)) return "guide";
  if (/\/(api|reference)\//.test(filePath)) return "api";
  return "guide";
}

export interface MarkdownExtractResult {
  nodes: GraphNode[];
  /**
   * Map from Document node id → list of symbol names / file paths found in that section.
   * Passed to the doc-linker which resolves them against the full symbol table.
   */
  codeRefs: Map<string, string[]>;
}

/**
 * Parse a single `.md` file and produce Document nodes — one per heading, or one
 * representing the whole file when there are no headings.
 */
export function extractMarkdownFile(opts: {
  repoId: string;
  relativePath: string;
  source: string;
}): MarkdownExtractResult {
  const { repoId, relativePath, source } = opts;
  const docType = inferDocType(relativePath);
  const sections = parseMarkdownSections(source);
  const nodes: GraphNode[] = [];
  const codeRefs = new Map<string, string[]>();

  if (sections.length === 0) {
    const name = basename(relativePath, extname(relativePath));
    const id = makeNodeId({ repoId, kind: "Document", path: relativePath, name });
    nodes.push({
      id,
      kind: "Document",
      repoId,
      name,
      path: relativePath,
      lineStart: 1,
      lineEnd: source.split("\n").length,
      docType,
      headingPath: "",
      section: source.slice(0, 2000),
      contentHash: createHash("sha1").update(source).digest("hex"),
      isExported: false,
    } as unknown as GraphNode);
    const refs = extractCodeRefs(source);
    if (refs.length > 0) codeRefs.set(id, refs);
    return { nodes, codeRefs };
  }

  for (const sec of sections) {
    const id = makeNodeId({
      repoId,
      kind: "Document",
      path: relativePath,
      name: sec.headingPath || sec.headingText,
      line: sec.lineStart,
    });
    nodes.push({
      id,
      kind: "Document",
      repoId,
      name: sec.headingText,
      path: relativePath,
      lineStart: sec.lineStart,
      lineEnd: sec.lineEnd,
      docType,
      headingPath: sec.headingPath,
      section: sec.content.slice(0, 2000),
      contentHash: createHash("sha1").update(sec.content).digest("hex"),
      isExported: false,
    } as unknown as GraphNode);
    const refs = extractCodeRefs(sec.content);
    if (refs.length > 0) codeRefs.set(id, refs);
  }

  return { nodes, codeRefs };
}
