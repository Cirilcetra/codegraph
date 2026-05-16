import type { Request, Response, Router } from "express";
import { EDGE_KINDS } from "@codegraph/shared";
import type { GraphClient } from "./types.js";

type GraphRow = Record<string, unknown>;

/**
 * Register unauthenticated viewer API routes on the given Express router:
 *
 *   GET /api/repos          → { repos: string[] }
 *   GET /api/graph?repoId=  → { repoId, nodes: [...], edges: [...] }
 *
 * These routes are intentionally public (no bearer auth) because they are
 * served only on the loopback interface and consumed by the browser viewer
 * on the same machine. The MCP/messages routes remain auth-gated.
 */
export function registerViewerApiRoutes(router: Router, graph: GraphClient): void {
  router.get("/api/repos", async (_req: Request, res: Response) => {
    try {
      const rows = await graph.query<GraphRow>(
        "MATCH (n:Symbol) RETURN DISTINCT n.repoId AS repoId ORDER BY repoId",
      );
      const repos = rows
        .map((r) => r.repoId)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
      res.json({ repos });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  router.get("/api/graph", async (req: Request, res: Response) => {
    const repoId = req.query.repoId as string | undefined;
    if (!repoId) {
      res.status(400).json({ error: "Missing repoId query parameter" });
      return;
    }
    const limit = Math.min(Number(req.query.limit) || 600, 2000);

    try {
      const nodeRows = await graph.query<GraphRow>(
        `MATCH (n:Symbol)
         WHERE n.repoId = $repoId
         RETURN n.id AS id, n.kind AS kind, n.name AS name,
                n.path AS path, n.lineStart AS lineStart
         LIMIT $limit`,
        { repoId, limit },
      );

      // Fetch edges per kind (Kuzu stores each rel-table separately).
      const edgeRows: Array<{ from: unknown; to: unknown; kind: string }> = [];
      const edgeLimit = limit * 3;
      for (const kind of EDGE_KINDS) {
        const rows = await graph.query<GraphRow>(
          `MATCH (a:Symbol)-[:${kind}]->(b:Symbol)
           WHERE a.repoId = $repoId AND b.repoId = $repoId
           RETURN a.id AS "from", b.id AS "to"
           LIMIT $edgeLimit`,
          { repoId, edgeLimit },
        );
        for (const r of rows) {
          edgeRows.push({ from: r.from, to: r.to, kind });
        }
      }

      res.json({ repoId, nodes: nodeRows, edges: edgeRows });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });
}
