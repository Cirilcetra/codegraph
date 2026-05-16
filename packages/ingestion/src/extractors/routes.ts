import Parser from "web-tree-sitter";

type SyntaxNode = Parser.SyntaxNode;
import { type GraphNode, type Language, makeNodeId } from "@codegraph/shared";
import { endLine, findChildByType, nodeText, startLine, walk } from "../walker.js";

const EXPRESS_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "all",
  "use",
]);

const HTTP_VERBS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "HEAD",
]);

export interface DetectRoutesInput {
  repoId: string;
  relativePath: string;
  absolutePath: string;
  fileId: string;
  rootNode: SyntaxNode;
  source: string;
  language: Language;
}

/**
 * Returns Route nodes for:
 *   1. Express `app.get('/x', handler)` / `router.post(...)` patterns.
 *   2. Next.js App Router `app/**\/route.ts` exports (`GET`, `POST`, ...).
 *   3. Next.js Pages Router `pages/api/**` default exports.
 */
export function detectRoutes(input: DetectRoutesInput): GraphNode[] {
  return [
    ...detectExpressRoutes(input),
    ...detectNextAppRouterRoutes(input),
    ...detectNextPagesApiRoutes(input),
  ];
}

function detectExpressRoutes(input: DetectRoutesInput): GraphNode[] {
  const out: GraphNode[] = [];
  for (const node of walk(input.rootNode)) {
    if (node.type !== "call_expression") continue;
    const callee = node.childForFieldName("function");
    if (!callee || callee.type !== "member_expression") continue;
    const obj = callee.childForFieldName("object");
    const prop = callee.childForFieldName("property");
    if (!obj || !prop) continue;
    const method = nodeText(prop, input.source).toLowerCase();
    if (!EXPRESS_METHODS.has(method)) continue;
    const args = node.childForFieldName("arguments");
    if (!args) continue;
    const firstArg = args.namedChild(0);
    if (!firstArg || firstArg.type !== "string") continue;
    const routePath = stripQuotes(nodeText(firstArg, input.source));
    if (!routePath.startsWith("/")) continue;
    const line = startLine(node);
    const name = `${method.toUpperCase()} ${routePath}`;
    out.push({
      id: makeNodeId({
        repoId: input.repoId,
        kind: "Route",
        path: input.relativePath,
        name,
        line,
      }),
      kind: "Route",
      repoId: input.repoId,
      name,
      path: input.relativePath,
      lineStart: line,
      lineEnd: endLine(node),
      method: method.toUpperCase(),
      routePath,
      framework: "express",
    });
  }
  return out;
}

function detectNextAppRouterRoutes(input: DetectRoutesInput): GraphNode[] {
  if (!/(^|\/)app\/.+\/route\.(ts|tsx|js|jsx|mjs|cjs)$/.test(input.relativePath)) return [];
  const routePath = appRoutePathFor(input.relativePath);
  const out: GraphNode[] = [];
  for (const node of walk(input.rootNode)) {
    if (node.type !== "export_statement") continue;
    // `export async function GET(...)` or `export const GET = ...`
    const decl = findChildByType(node, "function_declaration") ?? findChildByType(node, "lexical_declaration");
    if (!decl) continue;
    const name = extractTopLevelName(decl, input.source);
    if (!name || !HTTP_VERBS.has(name)) continue;
    const line = startLine(node);
    out.push({
      id: makeNodeId({
        repoId: input.repoId,
        kind: "Route",
        path: input.relativePath,
        name: `${name} ${routePath}`,
        line,
      }),
      kind: "Route",
      repoId: input.repoId,
      name: `${name} ${routePath}`,
      path: input.relativePath,
      lineStart: line,
      lineEnd: endLine(node),
      method: name,
      routePath,
      framework: "next-app",
    });
  }
  return out;
}

function detectNextPagesApiRoutes(input: DetectRoutesInput): GraphNode[] {
  if (!/(^|\/)pages\/api\//.test(input.relativePath)) return [];
  const routePath = pagesApiPathFor(input.relativePath);
  // Pages API uses a default-exported handler that responds to all verbs.
  for (const node of walk(input.rootNode)) {
    if (node.type !== "export_statement") continue;
    const text = nodeText(node, input.source);
    if (!/default/.test(text)) continue;
    const line = startLine(node);
    return [
      {
        id: makeNodeId({
          repoId: input.repoId,
          kind: "Route",
          path: input.relativePath,
          name: `ANY ${routePath}`,
          line,
        }),
        kind: "Route",
        repoId: input.repoId,
        name: `ANY ${routePath}`,
        path: input.relativePath,
        lineStart: line,
        lineEnd: endLine(node),
        method: "ANY",
        routePath,
        framework: "next-pages",
      },
    ];
  }
  return [];
}

function stripQuotes(s: string): string {
  return s.replace(/^["'`]/, "").replace(/["'`]$/, "");
}

function extractTopLevelName(decl: SyntaxNode, source: string): string | null {
  if (decl.type === "function_declaration") {
    const name = decl.childForFieldName("name");
    return name ? nodeText(name, source) : null;
  }
  if (decl.type === "lexical_declaration") {
    const declarator = findChildByType(decl, "variable_declarator");
    if (!declarator) return null;
    const name = declarator.childForFieldName("name");
    return name ? nodeText(name, source) : null;
  }
  return null;
}

function appRoutePathFor(relativePath: string): string {
  // app/(group)/users/[id]/route.ts -> /users/:id
  const idx = relativePath.indexOf("app/");
  const tail = idx >= 0 ? relativePath.slice(idx + "app/".length) : relativePath;
  const segments = tail
    .replace(/\/route\.[^/]+$/, "")
    .split("/")
    .filter((seg) => seg.length > 0 && !/^\(.*\)$/.test(seg)) // strip route groups
    .map((seg) => seg.replace(/^\[\.\.\.(.+)\]$/, ":$1*").replace(/^\[(.+)\]$/, ":$1"));
  return `/${segments.join("/")}` || "/";
}

function pagesApiPathFor(relativePath: string): string {
  const idx = relativePath.indexOf("pages/api/");
  const tail = idx >= 0 ? relativePath.slice(idx + "pages/api/".length) : relativePath;
  const base = tail.replace(/\.[^/.]+$/, "");
  const segments = base
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) =>
      seg
        .replace(/^\[\.\.\.(.+)\]$/, ":$1*")
        .replace(/^\[(.+)\]$/, ":$1")
        .replace(/^index$/, ""),
    )
    .filter((seg) => seg.length > 0);
  return `/api/${segments.join("/")}`.replace(/\/+$/, "") || "/api";
}
