export const NODE_KINDS = [
  "File",
  "Function",
  "Class",
  "Interface",
  "Component",
  "Route",
  "Variable",
] as const;

export type NodeKind = (typeof NODE_KINDS)[number];

export const EDGE_KINDS = [
  "IMPORTS",
  "CALLS",
  "RENDERS",
  "INHERITS",
  "DEFINES",
  "EXPORTS",
] as const;

export type EdgeKind = (typeof EDGE_KINDS)[number];

export const SUPPORTED_LANGUAGES = ["typescript", "tsx", "javascript", "jsx", "python"] as const;
export type Language = (typeof SUPPORTED_LANGUAGES)[number];
