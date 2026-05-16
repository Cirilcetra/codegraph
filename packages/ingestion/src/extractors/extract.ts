import { createHash } from "node:crypto";
import { basename } from "node:path";
import Parser from "web-tree-sitter";

type SyntaxNode = Parser.SyntaxNode;
import {
  type GraphEdge,
  type GraphNode,
  type Language,
  makeFileId,
  makeNodeId,
} from "@codegraph/shared";
import { parseSource } from "../parser.js";
import {
  endLine,
  findChildByType,
  findChildrenByType,
  isPascalCase,
  leadingCommentFor,
  nodeText,
  startLine,
  walk,
} from "../walker.js";
import { extractPythonFile } from "./extract-python.js";
import { detectRoutes } from "./routes.js";

export interface ExtractFileInput {
  repoId: string;
  /** Path of the file *relative to the repo root*. Drives node ids. */
  relativePath: string;
  /** Absolute path on disk, used for ROUTE framework detection. */
  absolutePath: string;
  language: Language;
  source: string;
}

export interface ExtractFileResult {
  file: GraphNode;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/**
 * Top-level extraction. Returns the file node, every symbol declared in the
 * file, and every edge that can be derived without cross-file knowledge.
 *
 * Some edges (CALLS, INHERITS, RENDERS) are emitted with
 * `unresolvedTargetName` set. The orchestrator resolves them against the
 * full symbol table after all files are parsed.
 *
 * Dispatches to language-specific extractors: Python has a distinct AST and
 * import model from JS/TS, so it lives in its own module.
 */
export async function extractFile(input: ExtractFileInput): Promise<ExtractFileResult> {
  if (input.language === "python") {
    return extractPythonFile(input);
  }
  return extractJsTsFile(input);
}

async function extractJsTsFile(input: ExtractFileInput): Promise<ExtractFileResult> {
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

  // Per-file map of declared symbol names -> ids. Lets us resolve
  // intra-file CALLS / RENDERS edges immediately and emit cross-file ones
  // as unresolved.
  const localSymbols = new Map<string, string>();

  // Pass 1: symbol declarations + DEFINES + EXPORTS + INHERITS.
  for (const node of walk(parsed.rootNode)) {
    const symbol = extractSymbol(node, input, parsed.source);
    if (!symbol) continue;
    nodes.push(symbol.node);
    localSymbols.set(symbol.node.name, symbol.node.id);
    edges.push({ kind: "DEFINES", fromId: fileId, toId: symbol.node.id });
    if (symbol.node.isExported) {
      edges.push({ kind: "EXPORTS", fromId: fileId, toId: symbol.node.id });
    }
    if (symbol.parentClass) {
      edges.push({
        kind: "INHERITS",
        fromId: symbol.node.id,
        toId: "",
        unresolvedTargetName: symbol.parentClass,
      });
    }
  }

  // Pass 2: imports - emit IMPORTS edges from the *file* to the resolved
  // target path. The orchestrator turns the path into a target node id.
  for (const node of walk(parsed.rootNode)) {
    if (node.type === "import_statement") {
      const src = findChildByType(node, "string");
      if (!src) continue;
      const raw = nodeText(src, parsed.source);
      const target = raw.slice(1, -1);
      edges.push({
        kind: "IMPORTS",
        fromId: fileId,
        toId: "",
        line: startLine(node),
        fromPath: input.relativePath,
        toPath: target,
        unresolvedTargetName: target,
      });
    }
  }

  // Pass 3: shallow CALLS edges. We walk every call_expression and emit an
  // edge from the *enclosing* symbol to the callee identifier. Cross-file
  // resolution happens later; here we just record the name.
  for (const node of walk(parsed.rootNode)) {
    if (node.type !== "call_expression") continue;
    const callee = node.childForFieldName("function");
    if (!callee) continue;
    const calleeName = extractCalleeName(callee, parsed.source);
    if (!calleeName) continue;
    const enclosing = findEnclosingSymbolId(node, input, parsed.source, localSymbols);
    if (!enclosing) continue;
    edges.push({
      kind: "CALLS",
      fromId: enclosing,
      toId: "",
      line: startLine(node),
      unresolvedTargetName: calleeName,
    });
  }

  // Pass 4: JSX renders edges. PascalCase opening / self-closing elements
  // are component usage; lowercase tags are HTML and are ignored.
  if (input.language === "tsx" || input.language === "jsx") {
    for (const node of walk(parsed.rootNode)) {
      if (node.type !== "jsx_opening_element" && node.type !== "jsx_self_closing_element") continue;
      const ident = node.childForFieldName("name") ?? findChildByType(node, "identifier");
      if (!ident) continue;
      const tag = nodeText(ident, parsed.source);
      if (!isPascalCase(tag)) continue;
      const enclosing = findEnclosingSymbolId(node, input, parsed.source, localSymbols);
      if (!enclosing) continue;
      edges.push({
        kind: "RENDERS",
        fromId: enclosing,
        toId: "",
        line: startLine(node),
        unresolvedTargetName: tag,
      });
    }
  }

  // Pass 5: route detection (Express handlers + Next.js file-system routes).
  const routes = detectRoutes({
    repoId: input.repoId,
    relativePath: input.relativePath,
    absolutePath: input.absolutePath,
    fileId,
    rootNode: parsed.rootNode,
    source: parsed.source,
    language: input.language,
  });
  for (const route of routes) {
    nodes.push(route);
    edges.push({ kind: "DEFINES", fromId: fileId, toId: route.id });
  }

  return { file, nodes, edges };
}

interface ExtractedSymbol {
  node: GraphNode;
  parentClass?: string;
}

function extractSymbol(
  node: SyntaxNode,
  input: ExtractFileInput,
  source: string,
): ExtractedSymbol | null {
  switch (node.type) {
    case "function_declaration":
    case "generator_function_declaration":
      return functionFromDeclaration(node, input, source);
    case "class_declaration":
      return classFromDeclaration(node, input, source);
    case "interface_declaration":
      return interfaceFromDeclaration(node, input, source, "Interface");
    case "type_alias_declaration":
      return interfaceFromDeclaration(node, input, source, "Interface");
    case "lexical_declaration":
    case "variable_declaration":
      return variableOrArrowFromDeclaration(node, input, source);
    default:
      return null;
  }
}

function functionFromDeclaration(
  node: SyntaxNode,
  input: ExtractFileInput,
  source: string,
): ExtractedSymbol | null {
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return null;
  const name = nodeText(nameNode, source);
  const line = startLine(node);
  // PascalCase declared functions that return JSX (e.g. `function Sidebar() { return
  // <nav/> }`) are React function components. The earlier extractor only classified
  // arrow-function components, which meant declared components landed as `Function`
  // and disappeared from `get_component_tree`.
  const isComponent =
    (input.language === "tsx" || input.language === "jsx") &&
    isPascalCase(name) &&
    containsJsx(node.childForFieldName("body"));
  const kind = isComponent ? "Component" : "Function";
  const id = makeNodeId({
    repoId: input.repoId,
    kind,
    path: input.relativePath,
    name,
    line,
  });
  return {
    node: {
      id,
      kind,
      repoId: input.repoId,
      name,
      path: input.relativePath,
      lineStart: line,
      lineEnd: endLine(node),
      signature: extractSignature(node, source),
      leadingComment: leadingCommentFor(parentForLeadingComment(node), source),
      isExported: isExported(node),
      ...(kind === "Function"
        ? { isAsync: hasAsyncModifier(node, source) }
        : {}),
    },
  };
}

function classFromDeclaration(
  node: SyntaxNode,
  input: ExtractFileInput,
  source: string,
): ExtractedSymbol | null {
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return null;
  const name = nodeText(nameNode, source);
  const line = startLine(node);
  const isComponent = looksLikeComponentClass(node, name, source);
  const kind = isComponent ? "Component" : "Class";
  const id = makeNodeId({
    repoId: input.repoId,
    kind,
    path: input.relativePath,
    name,
    line,
  });
  const parentClass = extractExtendsName(node, source);
  return {
    node: {
      id,
      kind,
      repoId: input.repoId,
      name,
      path: input.relativePath,
      lineStart: line,
      lineEnd: endLine(node),
      signature: `class ${name}${parentClass ? ` extends ${parentClass}` : ""}`,
      leadingComment: leadingCommentFor(parentForLeadingComment(node), source),
      isExported: isExported(node),
    },
    ...(parentClass !== undefined ? { parentClass } : {}),
  };
}

function interfaceFromDeclaration(
  node: SyntaxNode,
  input: ExtractFileInput,
  source: string,
  kind: "Interface",
): ExtractedSymbol | null {
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return null;
  const name = nodeText(nameNode, source);
  const line = startLine(node);
  const id = makeNodeId({
    repoId: input.repoId,
    kind,
    path: input.relativePath,
    name,
    line,
  });
  return {
    node: {
      id,
      kind,
      repoId: input.repoId,
      name,
      path: input.relativePath,
      lineStart: line,
      lineEnd: endLine(node),
      signature: nodeText(node, source).split("\n")[0]?.slice(0, 200) ?? "",
      leadingComment: leadingCommentFor(parentForLeadingComment(node), source),
      isExported: isExported(node),
    },
  };
}

/**
 * Handles `const x = () => ...` and `const X = () => <jsx/>`. The lexical
 * declaration may contain multiple declarators; we emit one symbol per
 * named declarator. Functions vs Components are distinguished by
 * PascalCase + JSX return value heuristic.
 */
function variableOrArrowFromDeclaration(
  node: SyntaxNode,
  input: ExtractFileInput,
  source: string,
): ExtractedSymbol | null {
  const declarators = findChildrenByType(node, "variable_declarator");
  if (declarators.length === 0) return null;
  // We can only return one symbol from this entry point. The walk visits
  // each declarator separately too, so picking the first preserves data
  // for "const a = 1, b = 2"-style edge cases.
  const decl = declarators[0];
  if (!decl) return null;
  const nameNode = decl.childForFieldName("name");
  const value = decl.childForFieldName("value");
  if (!nameNode) return null;
  // Destructuring patterns (`const [a, b] = ...`, `const { x } = ...`) produce a
  // composite name node whose text is the literal source slice. Emitting `[a, b]` as
  // the symbol name pollutes the graph and breaks `find_callers` / `affected_by`
  // lookups. Phase-1 simply drops these; the underlying values are still reachable via
  // their parent file's DEFINES edges.
  if (nameNode.type !== "identifier" && nameNode.type !== "property_identifier") {
    return null;
  }
  const name = nodeText(nameNode, source);
  const line = startLine(decl);

  const isArrow = value?.type === "arrow_function" || value?.type === "function_expression";
  if (isArrow) {
    const isComponent = isPascalCase(name) && containsJsx(value);
    const kind = isComponent ? "Component" : "Function";
    const id = makeNodeId({
      repoId: input.repoId,
      kind,
      path: input.relativePath,
      name,
      line,
    });
    return {
      node: {
        id,
        kind,
        repoId: input.repoId,
        name,
        path: input.relativePath,
        lineStart: line,
        lineEnd: endLine(decl),
        signature: extractSignature(value, source),
        leadingComment: leadingCommentFor(node, source),
        isExported: isExported(node),
        ...(kind === "Function" ? { isArrow: true } : {}),
      },
    };
  }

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
      lineEnd: endLine(decl),
      signature: nodeText(decl, source).split("\n")[0]?.slice(0, 200) ?? "",
      leadingComment: leadingCommentFor(node, source),
      isExported: isExported(node),
    },
  };
}

function extractSignature(node: SyntaxNode | null, source: string): string {
  if (!node) return "";
  const params = node.childForFieldName("parameters");
  const ret = node.childForFieldName("return_type");
  const name = node.childForFieldName("name");
  const head = name ? nodeText(name, source) : "";
  const ps = params ? nodeText(params, source) : "()";
  const rs = ret ? ` ${nodeText(ret, source)}` : "";
  return `${head}${ps}${rs}`.trim().slice(0, 200);
}

/**
 * Decide which name a call expression represents. For a bare identifier, the answer is
 * the identifier itself. For member expressions like `api.get(...)` we deliberately
 * surface the *object* identifier (`api`) instead of the method (`get`): in real-world
 * frontends the object is the meaningful symbol (the imported client, store, or hook
 * instance), while the method is a generic verb that collides across the graph.
 * `find_callers("api")` then returns every site that uses the imported `api` client,
 * which is what the agent typically wants.
 *
 * For deep chains (`getApi().query()`, `a.b.c()`) we fall back to the property name -
 * the object is not a simple identifier, so the heuristic above can't apply.
 */
function extractCalleeName(callee: SyntaxNode, source: string): string | null {
  if (callee.type === "identifier") return nodeText(callee, source);
  if (callee.type === "member_expression") {
    const object = callee.childForFieldName("object");
    if (object && object.type === "identifier") {
      return nodeText(object, source);
    }
    const property = callee.childForFieldName("property");
    if (property) return nodeText(property, source);
  }
  return null;
}

function extractExtendsName(classNode: SyntaxNode, source: string): string | undefined {
  const heritage = findChildByType(classNode, "class_heritage");
  if (!heritage) return undefined;
  const extendsClause = findChildByType(heritage, "extends_clause");
  if (!extendsClause) {
    // tree-sitter-typescript flattens heritage differently; check direct
    // identifier children of class_heritage as a fallback.
    const ident = findChildByType(heritage, "identifier");
    if (ident) return nodeText(ident, source);
    return undefined;
  }
  const ident =
    findChildByType(extendsClause, "identifier") ??
    findChildByType(extendsClause, "member_expression");
  return ident ? nodeText(ident, source) : undefined;
}

function looksLikeComponentClass(classNode: SyntaxNode, name: string, source: string): boolean {
  if (!isPascalCase(name)) return false;
  const parent = extractExtendsName(classNode, source) ?? "";
  return /(?:^|\.)Component$|PureComponent$/.test(parent);
}

function containsJsx(node: SyntaxNode | null): boolean {
  if (!node) return false;
  for (const child of walk(node)) {
    if (
      child.type === "jsx_element" ||
      child.type === "jsx_self_closing_element" ||
      child.type === "jsx_fragment"
    ) {
      return true;
    }
  }
  return false;
}

function hasAsyncModifier(node: SyntaxNode, source: string): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child) continue;
    if (child.type === "async" || nodeText(child, source) === "async") return true;
    // Stop after we leave the declaration's modifier head.
    if (child.type === "function" || child.type === "class") return false;
  }
  return false;
}

function isExported(node: SyntaxNode): boolean {
  let cursor: SyntaxNode | null = node.parent;
  while (cursor) {
    if (cursor.type === "export_statement") return true;
    if (cursor.type === "program") return false;
    cursor = cursor.parent;
  }
  return false;
}

/**
 * When fetching a leading comment, we want the comment *above* the
 * `export` wrapper, not above the inner declaration. So we hop up to the
 * outermost export_statement before looking for siblings.
 */
function parentForLeadingComment(node: SyntaxNode): SyntaxNode {
  let cursor: SyntaxNode = node;
  while (cursor.parent && cursor.parent.type === "export_statement") {
    cursor = cursor.parent;
  }
  return cursor;
}

function findEnclosingSymbolId(
  node: SyntaxNode,
  input: ExtractFileInput,
  source: string,
  localSymbols: Map<string, string>,
): string | null {
  let cursor: SyntaxNode | null = node.parent;
  while (cursor) {
    if (
      cursor.type === "function_declaration" ||
      cursor.type === "method_definition" ||
      cursor.type === "class_declaration" ||
      cursor.type === "arrow_function" ||
      cursor.type === "function_expression"
    ) {
      const name = enclosingDeclarationName(cursor, source);
      if (name) {
        const id = localSymbols.get(name);
        if (id) return id;
      }
    }
    cursor = cursor.parent;
  }
  // Falls back to the file node so module-level expressions still get a
  // sensible "from" endpoint.
  return makeFileId({ repoId: input.repoId, path: input.relativePath });
}

function enclosingDeclarationName(node: SyntaxNode, source: string): string | null {
  const nameField = node.childForFieldName("name");
  if (nameField) return nodeText(nameField, source);
  // Arrow functions and function expressions carry their name on the
  // surrounding variable_declarator.
  let cursor: SyntaxNode | null = node.parent;
  while (cursor) {
    if (cursor.type === "variable_declarator") {
      const declName = cursor.childForFieldName("name");
      if (declName) return nodeText(declName, source);
      return null;
    }
    if (cursor.type === "function_declaration" || cursor.type === "class_declaration") return null;
    cursor = cursor.parent;
  }
  return null;
}

function sha1(s: string): string {
  return createHash("sha1").update(s).digest("hex");
}
