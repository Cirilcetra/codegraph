import Parser from "web-tree-sitter";

type SyntaxNode = Parser.SyntaxNode;

/**
 * Lazy depth-first walk that yields every descendant. Excludes the root
 * itself. Used by extractors to find symbols anywhere in a file without
 * stitching together SyntaxNode cursor APIs.
 */
export function* walk(node: SyntaxNode): Generator<SyntaxNode> {
  const stack: SyntaxNode[] = [];
  for (let i = node.namedChildCount - 1; i >= 0; i--) {
    const child = node.namedChild(i);
    if (child) stack.push(child);
  }
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    yield current;
    for (let i = current.namedChildCount - 1; i >= 0; i--) {
      const child = current.namedChild(i);
      if (child) stack.push(child);
    }
  }
}

export function findChildByType(node: SyntaxNode, type: string): SyntaxNode | null {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child && child.type === type) return child;
  }
  return null;
}

export function findChildrenByType(node: SyntaxNode, type: string): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child && child.type === type) out.push(child);
  }
  return out;
}

export function nodeText(node: SyntaxNode, source: string): string {
  return source.slice(node.startIndex, node.endIndex);
}

/**
 * Tree-sitter line numbers are 0-indexed; we surface 1-indexed numbers
 * everywhere downstream so they match what editors and stack traces use.
 */
export function startLine(node: SyntaxNode): number {
  return node.startPosition.row + 1;
}

export function endLine(node: SyntaxNode): number {
  return node.endPosition.row + 1;
}

/**
 * Returns the leading line-comment block immediately above `node`, joined
 * into a single string. Empty string when no comment is found.
 */
export function leadingCommentFor(node: SyntaxNode, source: string): string {
  let cursor: SyntaxNode | null = node.previousNamedSibling;
  const lines: string[] = [];
  while (cursor && /comment/.test(cursor.type)) {
    lines.unshift(stripCommentMarkers(nodeText(cursor, source)));
    cursor = cursor.previousNamedSibling;
  }
  return lines.join("\n").trim();
}

function stripCommentMarkers(text: string): string {
  return text
    .replace(/^\/\*+/, "")
    .replace(/\*+\/$/, "")
    .replace(/^\/\//gm, "")
    .replace(/^\s*\*/gm, "")
    .trim();
}

export function isPascalCase(name: string): boolean {
  return /^[A-Z][A-Za-z0-9]*$/.test(name);
}
