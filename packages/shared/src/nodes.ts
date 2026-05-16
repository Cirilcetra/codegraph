import type { Language, NodeKind } from "./kinds.js";

export interface BaseNode {
  id: string;
  kind: NodeKind;
  repoId: string;
  name: string;
  path: string;
  lineStart: number;
  lineEnd: number;
  signature?: string;
  leadingComment?: string;
  isExported?: boolean;
}

export interface FileNode extends BaseNode {
  kind: "File";
  language: Language;
  sizeBytes: number;
  contentHash: string;
}

export interface FunctionNode extends BaseNode {
  kind: "Function";
  isAsync?: boolean;
  isArrow?: boolean;
}

export interface ClassNode extends BaseNode {
  kind: "Class";
}

export interface InterfaceNode extends BaseNode {
  kind: "Interface";
}

export interface ComponentNode extends BaseNode {
  kind: "Component";
  props?: string[];
}

export interface RouteNode extends BaseNode {
  kind: "Route";
  method: string;
  routePath: string;
  framework: "express" | "next-app" | "next-pages";
}

export interface VariableNode extends BaseNode {
  kind: "Variable";
}

export type GraphNode =
  | FileNode
  | FunctionNode
  | ClassNode
  | InterfaceNode
  | ComponentNode
  | RouteNode
  | VariableNode;

/**
 * Subset of node fields used for embeddings. The embedder pulls these
 * across packages without re-deriving signatures.
 */
export interface EmbeddableSymbol {
  id: string;
  kind: NodeKind;
  name: string;
  path: string;
  signature?: string;
  leadingComment?: string;
}
