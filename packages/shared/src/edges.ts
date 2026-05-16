import type { EdgeKind } from "./kinds.js";

export interface GraphEdge {
  kind: EdgeKind;
  fromId: string;
  toId: string;
  fromPath?: string;
  toPath?: string;
  line?: number;
  /**
   * For unresolved edges where we have a name but not yet an id (e.g. CALLS
   * without a confirmed callee). The ingestion orchestrator runs a
   * resolution pass after all nodes are inserted to turn these into
   * concrete `toId` values.
   */
  unresolvedTargetName?: string;
}
