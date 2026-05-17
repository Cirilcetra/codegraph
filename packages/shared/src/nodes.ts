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

// Phase 1 — meaning layer nodes
export interface DocumentNode extends BaseNode {
  kind: "Document";
  /** e.g. "readme" | "guide" | "api" | "changelog" | "contributing" | "agents" */
  docType: string;
  /** Heading breadcrumb, e.g. "Installation > Prerequisites" */
  headingPath: string;
  /** Section body text (capped at 2000 chars for storage). */
  section: string;
}

export interface FeatureNode extends BaseNode {
  kind: "Feature";
  /** LLM-generated one-sentence description of what this feature does. */
  featurePurpose: string;
  /** ID of the most central symbol node (highest fanIn) in this cluster. */
  centroidNodeId: string;
}

// Phase 2 Week 3 — git history nodes
export interface CommitNode extends BaseNode {
  kind: "Commit";
  /** Full 40-char SHA. */
  sha: string;
  authorEmail: string;
  /** Unix epoch seconds. */
  committedAt: number;
}

export interface AuthorNode extends BaseNode {
  kind: "Author";
  authorEmail: string;
}

// Phase 2 Week 5 — memory nodes
export type MemoryKind = "decision" | "gotcha" | "context" | "personal";

export interface MemoryNode extends BaseNode {
  kind: "Memory";
  memoryKind: MemoryKind;
  /** Origin of the memory: "chat" | "decision-file" | "manual". */
  source: string;
  /** Full distilled prose content. */
  content: string;
  /** Original chat session id, if captured from a transcript. */
  chatId: string;
  /** ISO-8601 creation timestamp. */
  createdAt: string;
  /** ID of a newer memory that supersedes this one. */
  supersededBy: string;
}

export type GraphNode =
  | FileNode
  | FunctionNode
  | ClassNode
  | InterfaceNode
  | ComponentNode
  | RouteNode
  | VariableNode
  | DocumentNode
  | FeatureNode
  | CommitNode
  | AuthorNode
  | MemoryNode;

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
