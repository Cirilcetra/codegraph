export const NODE_KINDS = [
  "File",
  "Function",
  "Class",
  "Interface",
  "Component",
  "Route",
  "Variable",
  // Phase 1 — meaning layer
  "Document",
  "Feature",
  // Phase 2 — living layer
  "Commit",
  "Author",
  "Memory",
] as const;

export type NodeKind = (typeof NODE_KINDS)[number];

export const EDGE_KINDS = [
  "IMPORTS",
  "CALLS",
  "RENDERS",
  "INHERITS",
  "DEFINES",
  "EXPORTS",
  // Phase 1 — meaning layer
  "DOCUMENTS",
  "EXPLAINS",
  "BELONGS_TO_FEATURE",
  // Phase 2 Week 3 — git history
  "MODIFIED_IN",
  "AUTHORED_BY",
  "CO_CHANGED_WITH",
  // Phase 2 Week 4 — coverage + errors
  "COVERED_BY",
  "ERRORED_IN",
  // Phase 2 Week 5 — memory
  "ABOUT",
  "CONFLICTS_WITH",
] as const;

export type EdgeKind = (typeof EDGE_KINDS)[number];

export const SUPPORTED_LANGUAGES = ["typescript", "tsx", "javascript", "jsx", "python"] as const;
export type Language = (typeof SUPPORTED_LANGUAGES)[number];
