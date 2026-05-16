import { createHash } from "node:crypto";
import { basename } from "node:path";
import Parser from "web-tree-sitter";

type SyntaxNode = Parser.SyntaxNode;
import {
  type GraphEdge,
  type GraphNode,
  makeFileId,
  makeNodeId,
} from "@codegraph/shared";
import { parseSource } from "../parser.js";
import { endLine, findChildByType, nodeText, startLine, walk } from "../walker.js";
import type { ExtractFileInput, ExtractFileResult } from "./extract.js";

/**
 * Python extractor. Emits the same `GraphNode` / `GraphEdge` shapes as the JS/TS
 * extractor so the rest of the pipeline (resolver, embedder, MCP tools) is
 * language-agnostic. Scope of v1:
 *
 *   - `function_definition` / `class_definition` (including those wrapped in
 *     `decorated_definition`) become `Function` / `Class` nodes.
 *   - Module-level assignments to a plain identifier become `Variable` nodes.
 *   - `import_statement` + `import_from_statement` produce `IMPORTS` edges with
 *     the spec rewritten into a repo-relative path the shared resolver understands
 *     (e.g. `from .utils import x` -> `./utils`, `from app.services import y`
 *     -> `app/services`).
 *   - `call` expressions inside a function/class become `CALLS` edges keyed by the
 *     callee's last name segment.
 *
 * Out of scope for v1: `Interface` (Python has no analog), `Component` /
 * `RENDERS`, FastAPI/Flask route detection (handled in a separate pass when we
 * add it), import-alias-aware call resolution.
 */
export async function extractPythonFile(input: ExtractFileInput): Promise<ExtractFileResult> {
  const parsed = await parseSource(input.source, input.language);

  const fileId = makeFileId({ repoId: input.repoId, path: input.relativePath });
  const file: GraphNode = {
    id: fileId,
    kind: "File",
    repoId: input.repoId,
    name: basename(input.relativePath),
    path: input.relativePath,
    lineStart: 1,
    lineEnd: Math.max(1, parsed.rootNode.endPosition.row + 1),
    language: input.language,
    sizeBytes: Buffer.byteLength(input.source, "utf8"),
    contentHash: sha1(input.source),
  };

  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  // Local symbol name -> id, used for intra-file call resolution. Cross-file
  // calls are emitted unresolved and matched by the orchestrator's resolver.
  const localSymbols = new Map<string, string>();

  // Pass 1: function / class / module-level variable declarations.
  for (const node of walk(parsed.rootNode)) {
    const symbol = extractPythonSymbol(node, input, parsed.source);
    if (!symbol) continue;
    nodes.push(symbol.node);
    localSymbols.set(symbol.node.name, symbol.node.id);
    edges.push({ kind: "DEFINES", fromId: fileId, toId: symbol.node.id });
    if (symbol.node.isExported) {
      edges.push({ kind: "EXPORTS", fromId: fileId, toId: symbol.node.id });
    }
    for (const parent of symbol.parentClasses ?? []) {
      edges.push({
        kind: "INHERITS",
        fromId: symbol.node.id,
        toId: "",
        unresolvedTargetName: parent,
      });
    }
  }

  // Pass 2: imports. Rewrite Python module syntax to a repo-relative spec the
  // shared resolver can match against `knownFilePaths`.
  for (const node of walk(parsed.rootNode)) {
    if (node.type === "import_statement") {
      for (const moduleNode of moduleNamesInImport(node)) {
        const spec = dottedNameToPath(moduleNode, parsed.source);
        if (!spec) continue;
        edges.push({
          kind: "IMPORTS",
          fromId: fileId,
          toId: "",
          line: startLine(node),
          fromPath: input.relativePath,
          toPath: spec,
          unresolvedTargetName: spec,
        });
      }
    } else if (node.type === "import_from_statement") {
      const moduleNode = node.childForFieldName("module_name");
      if (!moduleNode) continue;
      const spec = moduleSpecFromFromImport(moduleNode, parsed.source);
      if (!spec) continue;
      edges.push({
        kind: "IMPORTS",
        fromId: fileId,
        toId: "",
        line: startLine(node),
        fromPath: input.relativePath,
        toPath: spec,
        unresolvedTargetName: spec,
      });
    }
  }

  // Pass 3: CALLS. Enclosing symbol is the nearest function/class we already
  // recorded in `localSymbols`; calls outside any defined symbol (top-level
  // module code) are dropped.
  for (const node of walk(parsed.rootNode)) {
    if (node.type !== "call") continue;
    const callee = node.childForFieldName("function");
    if (!callee) continue;
    const calleeName = extractCalleeName(callee, parsed.source);
    if (!calleeName) continue;
    const enclosing = findEnclosingPythonSymbolId(node, localSymbols, parsed.source);
    if (!enclosing) continue;
    edges.push({
      kind: "CALLS",
      fromId: enclosing,
      toId: "",
      line: startLine(node),
      unresolvedTargetName: calleeName,
    });
  }

  return { file, nodes, edges };
}

interface PythonSymbol {
  node: GraphNode;
  parentClasses?: string[];
}

function extractPythonSymbol(
  node: SyntaxNode,
  input: ExtractFileInput,
  source: string,
): PythonSymbol | null {
  switch (node.type) {
    case "function_definition":
      return pythonFunction(node, input, source);
    case "class_definition":
      return pythonClass(node, input, source);
    case "assignment":
      return pythonModuleVariable(node, input, source);
    default:
      return null;
  }
}

function pythonFunction(
  node: SyntaxNode,
  input: ExtractFileInput,
  source: string,
): PythonSymbol | null {
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return null;
  const name = nodeText(nameNode, source);
  // Top-of-the-def line. If the def is wrapped in a `decorated_definition`, the
  // decorators sit on earlier lines but the symbol's "real" location is the
  // `def`/`class` keyword line, which matches what editors and stack traces use.
  const line = startLine(node);
  const id = makeNodeId({
    repoId: input.repoId,
    kind: "Function",
    path: input.relativePath,
    name,
    line,
  });
  return {
    node: {
      id,
      kind: "Function",
      repoId: input.repoId,
      name,
      path: input.relativePath,
      lineStart: decoratedLineStart(node),
      lineEnd: endLine(node),
      signature: pythonDefSignature(node, source, "def"),
      leadingComment: pythonDocstring(node, source),
      isExported: isPythonExported(name),
      isAsync: isAsyncFunctionDef(node, source),
    },
  };
}

function pythonClass(
  node: SyntaxNode,
  input: ExtractFileInput,
  source: string,
): PythonSymbol | null {
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return null;
  const name = nodeText(nameNode, source);
  const line = startLine(node);
  const id = makeNodeId({
    repoId: input.repoId,
    kind: "Class",
    path: input.relativePath,
    name,
    line,
  });
  const parents = extractPythonBaseClasses(node, source);
  return {
    node: {
      id,
      kind: "Class",
      repoId: input.repoId,
      name,
      path: input.relativePath,
      lineStart: decoratedLineStart(node),
      lineEnd: endLine(node),
      signature: pythonDefSignature(node, source, "class"),
      leadingComment: pythonDocstring(node, source),
      isExported: isPythonExported(name),
    },
    ...(parents.length > 0 ? { parentClasses: parents } : {}),
  };
}

/**
 * Emit a `Variable` node only for module-level assignments of the form
 * `NAME = <expr>`. Tuple unpacking, class attributes, and locals inside a
 * function body are intentionally skipped to keep the graph signal-to-noise
 * high.
 */
function pythonModuleVariable(
  node: SyntaxNode,
  input: ExtractFileInput,
  source: string,
): PythonSymbol | null {
  // Module-level scoping: assignment's parent is `expression_statement`, whose
  // parent is `module`.
  const stmtParent = node.parent;
  if (!stmtParent || stmtParent.type !== "expression_statement") return null;
  const moduleParent = stmtParent.parent;
  if (!moduleParent || moduleParent.type !== "module") return null;

  const left = node.childForFieldName("left");
  if (!left || left.type !== "identifier") return null;
  const name = nodeText(left, source);
  const line = startLine(node);
  const id = makeNodeId({
    repoId: input.repoId,
    kind: "Variable",
    path: input.relativePath,
    name,
    line,
  });
  return {
    node: {
      id,
      kind: "Variable",
      repoId: input.repoId,
      name,
      path: input.relativePath,
      lineStart: line,
      lineEnd: endLine(node),
      signature: nodeText(node, source).split("\n")[0]?.slice(0, 200) ?? "",
      isExported: isPythonExported(name),
    },
  };
}

/** Python "export" convention: a name is public iff it doesn't start with `_`. */
function isPythonExported(name: string): boolean {
  return !name.startsWith("_");
}

/** `async def foo(): ...` -> true. tree-sitter-python keeps `async` as a leading unnamed token. */
function isAsyncFunctionDef(node: SyntaxNode, source: string): boolean {
  return nodeText(node, source).trimStart().startsWith("async");
}

/**
 * When a def is wrapped in `decorated_definition`, the user-visible block starts
 * at the first decorator line. Using that as `lineStart` makes blast-radius
 * tools point at the right span.
 */
function decoratedLineStart(node: SyntaxNode): number {
  const parent = node.parent;
  if (parent && parent.type === "decorated_definition") {
    return startLine(parent);
  }
  return startLine(node);
}

/** First line of the def header, trimmed and capped. */
function pythonDefSignature(node: SyntaxNode, source: string, keyword: "def" | "class"): string {
  const text = nodeText(node, source);
  const firstLine = text.split("\n")[0]?.trim() ?? "";
  // Strip trailing colon for a cleaner signature.
  const cleaned = firstLine.replace(/:\s*$/, "");
  if (cleaned.length > 0) return cleaned.slice(0, 200);
  return `${keyword} ?`;
}

/**
 * Returns the docstring of a function/class as a leading comment if one is the
 * first statement of the body. Python uses string literals at the top of a block
 * instead of comments above the def, so this is the closest analog to the JS
 * extractor's leading-comment capture.
 */
function pythonDocstring(node: SyntaxNode, source: string): string {
  const body = node.childForFieldName("body");
  if (!body) return "";
  const firstStmt = body.namedChild(0);
  if (!firstStmt || firstStmt.type !== "expression_statement") return "";
  const expr = firstStmt.namedChild(0);
  if (!expr || expr.type !== "string") return "";
  const raw = nodeText(expr, source);
  return stripPythonStringQuotes(raw).trim();
}

function stripPythonStringQuotes(raw: string): string {
  // Handles triple and single-quoted forms, optional prefixes (r, b, f, u, rb...).
  const withoutPrefix = raw.replace(/^[rRbBuUfF]+/, "");
  if (withoutPrefix.startsWith('"""') && withoutPrefix.endsWith('"""')) {
    return withoutPrefix.slice(3, -3);
  }
  if (withoutPrefix.startsWith("'''") && withoutPrefix.endsWith("'''")) {
    return withoutPrefix.slice(3, -3);
  }
  if (
    (withoutPrefix.startsWith('"') && withoutPrefix.endsWith('"')) ||
    (withoutPrefix.startsWith("'") && withoutPrefix.endsWith("'"))
  ) {
    return withoutPrefix.slice(1, -1);
  }
  return withoutPrefix;
}

/**
 * Collect base-class names from `class Foo(Bar, mod.Baz, metaclass=Meta): ...`.
 * Keyword args (`metaclass=...`) are skipped; attribute references collapse to
 * their last segment so the resolver can match `Baz` against the symbol table.
 */
function extractPythonBaseClasses(node: SyntaxNode, source: string): string[] {
  const supers = node.childForFieldName("superclasses");
  if (!supers) return [];
  const out: string[] = [];
  for (let i = 0; i < supers.namedChildCount; i++) {
    const arg = supers.namedChild(i);
    if (!arg) continue;
    if (arg.type === "keyword_argument") continue;
    const name = extractCalleeName(arg, source);
    if (name) out.push(name);
  }
  return out;
}

/**
 * `import_statement` may contain one or more `dotted_name` / `aliased_import`
 * children. We extract the underlying module name from each so a single
 * `import a, b.c` produces two IMPORTS edges.
 */
function moduleNamesInImport(importNode: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let i = 0; i < importNode.namedChildCount; i++) {
    const child = importNode.namedChild(i);
    if (!child) continue;
    if (child.type === "dotted_name") {
      out.push(child);
    } else if (child.type === "aliased_import") {
      const inner = child.childForFieldName("name") ?? findChildByType(child, "dotted_name");
      if (inner) out.push(inner);
    }
  }
  return out;
}

/** Convert `a.b.c` (a `dotted_name`) to a repo-rooted spec `a/b/c`. */
function dottedNameToPath(node: SyntaxNode, source: string): string | null {
  if (node.type !== "dotted_name") return null;
  const segments: string[] = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const ident = node.namedChild(i);
    if (!ident) continue;
    segments.push(nodeText(ident, source));
  }
  if (segments.length === 0) return null;
  return segments.join("/");
}

/**
 * `from .utils import x`        module_name = `relative_import` with one dot
 * `from ..pkg.sub import x`     module_name = `relative_import` with two dots + dotted_name
 * `from app.services import x`  module_name = `dotted_name`
 *
 * Output specs match what the shared resolver expects:
 *   - relative -> `./X`, `../X`, `../../X`
 *   - absolute -> `app/services` (resolved against repo root as a final fallback)
 */
function moduleSpecFromFromImport(moduleNode: SyntaxNode, source: string): string | null {
  if (moduleNode.type === "dotted_name") {
    return dottedNameToPath(moduleNode, source);
  }
  if (moduleNode.type !== "relative_import") return null;
  // The prefix is an unnamed token (`.`, `..`, `...`). Count dots by scanning text.
  let dotCount = 0;
  let dottedSpec: string | null = null;
  for (let i = 0; i < moduleNode.childCount; i++) {
    const child = moduleNode.child(i);
    if (!child) continue;
    if (child.type === "import_prefix") {
      dotCount = nodeText(child, source).length;
    } else if (child.type === "dotted_name") {
      dottedSpec = dottedNameToPath(child, source);
    }
  }
  if (dotCount === 0) return dottedSpec;
  // One dot = current package. Two dots = parent package. We translate to
  // `./X` (zero `../` hops) and `../X` (one `../` hop), etc.
  const upHops = "../".repeat(Math.max(0, dotCount - 1));
  const base = upHops.length > 0 ? upHops.slice(0, -1) : ".";
  if (dottedSpec) return `${base}/${dottedSpec}`;
  return base;
}

/**
 * Reduce a callee expression to a single name:
 *   - `foo(...)`        -> `foo`
 *   - `obj.method(...)` -> `method` (last attribute segment)
 *   - `mod.sub.fn(...)` -> `fn`
 * Anything else (subscripts, calls of calls, lambdas) yields null and the call
 * is dropped, matching the JS extractor's "best-effort name" stance.
 */
function extractCalleeName(node: SyntaxNode, source: string): string | null {
  if (node.type === "identifier") {
    return nodeText(node, source);
  }
  if (node.type === "attribute") {
    const attr = node.childForFieldName("attribute");
    if (attr && attr.type === "identifier") return nodeText(attr, source);
    return null;
  }
  return null;
}

/**
 * Walk up the parent chain until we hit a function/class definition whose name
 * we recorded during Pass 1. Returns the symbol's id, or null if the call
 * sits at module scope.
 */
function findEnclosingPythonSymbolId(
  node: SyntaxNode,
  localSymbols: Map<string, string>,
  source: string,
): string | null {
  let cursor: SyntaxNode | null = node.parent;
  while (cursor) {
    if (cursor.type === "function_definition" || cursor.type === "class_definition") {
      const nameNode = cursor.childForFieldName("name");
      if (nameNode) {
        const id = localSymbols.get(nodeText(nameNode, source));
        if (id) return id;
      }
    }
    cursor = cursor.parent;
  }
  return null;
}

function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}
