import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, dirname, join } from "node:path";
import Parser from "web-tree-sitter";
import type { Language as LanguageKind } from "@codegraph/shared";

const require = createRequire(import.meta.url);

/** Maps our `Language` union to the wasm grammar bundled by `tree-sitter-wasms`. */
const GRAMMAR_FILE: Record<LanguageKind, string> = {
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  jsx: "tree-sitter-javascript.wasm",
  python: "tree-sitter-python.wasm",
};

let initPromise: Promise<void> | null = null;
const languageCache = new Map<LanguageKind, Parser.Language>();

async function ensureInit(): Promise<void> {
  if (!initPromise) initPromise = Parser.init();
  await initPromise;
}

function grammarPath(lang: LanguageKind): string {
  let pkgRoot: string;
  try {
    pkgRoot = dirname(require.resolve("tree-sitter-wasms/package.json"));
  } catch {
    // Fallback for environments where tree-sitter-wasms is not installed
    pkgRoot = join(dirname(require.resolve("web-tree-sitter")), "..", "tree-sitter-wasms");
  }
  return join(pkgRoot, "out", GRAMMAR_FILE[lang]);
}

export async function loadLanguage(lang: LanguageKind): Promise<Parser.Language> {
  await ensureInit();
  const cached = languageCache.get(lang);
  if (cached) return cached;
  const buffer = await readFile(grammarPath(lang));
  // Load from Uint8Array; web-tree-sitter's fetch fallback doesn't work in plain Node.
  const loaded = await Parser.Language.load(new Uint8Array(buffer));
  languageCache.set(lang, loaded);
  return loaded;
}

export function detectLanguage(filePath: string): LanguageKind | null {
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case ".ts":
      return "typescript";
    case ".tsx":
      return "tsx";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "jsx";
    case ".py":
      return "python";
    default:
      return null;
  }
}

export interface ParsedFile {
  tree: Parser.Tree;
  rootNode: Parser.SyntaxNode;
  language: LanguageKind;
  source: string;
}

export async function parseSource(source: string, language: LanguageKind): Promise<ParsedFile> {
  const lang = await loadLanguage(language);
  const parser = new Parser();
  parser.setLanguage(lang);
  const tree = parser.parse(source);
  if (!tree) {
    throw new Error(`tree-sitter failed to parse ${language} source`);
  }
  return {
    tree,
    rootNode: tree.rootNode,
    language,
    source,
  };
}
