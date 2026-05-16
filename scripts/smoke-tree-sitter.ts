/**
 * Smoke test: tree-sitter parser.
 * Parses a small inline TypeScript snippet and prints node counts.
 * Exits non-zero on any error.
 */
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { parseSource, detectLanguage } from "@codegraph/ingestion";

// Minimal TS snippet to parse
const SAMPLE_SOURCE = `
import { useState } from "react";

export interface User {
  id: string;
  name: string;
}

export function useUser(id: string): User | null {
  const [user, setUser] = useState<User | null>(null);
  return user;
}

export const greet = (name: string) => \`Hello, \${name}!\`;
`;

async function run() {
  const lang = detectLanguage("sample.ts");
  if (!lang) throw new Error("Could not detect language for .ts");

  const parsed = await parseSource(SAMPLE_SOURCE, lang);
  const root = parsed.rootNode;

  // Count named nodes depth-first
  let count = 0;
  function walk(node: typeof root) {
    count++;
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child) walk(child);
    }
  }
  walk(root);

  console.log(`✓ tree-sitter smoke: parsed ${count} AST nodes from TypeScript snippet`);
  console.log(`  Root type: ${root.type}, named children: ${root.namedChildCount}`);
  console.log(`  Language: ${parsed.language}`);

  void writeFileSync; void unlinkSync; void join; void tmpdir; void randomBytes;
}

run().catch((err) => {
  console.error("✗ tree-sitter smoke FAILED:", err);
  process.exit(1);
});
