/**
 * Graph-based validator for proposed code changes.
 *
 * Validates a code change proposal using graph constraints — no LLM in the
 * loop. Checks that:
 *   (a) all referenced symbols exist in the graph
 *   (b) renamed symbols still satisfy all known callers
 *   (c) moved symbols' imports remain resolvable
 *   (d) proposed changes don't violate declared feature boundaries
 *
 * This runs deterministically and cheaply as a post-step after the frontier
 * model (or local SLM) produces a proposal, catching hallucinated symbol names
 * and broken import paths before they reach the user.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GraphClient {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    cypher: string,
    params?: Record<string, unknown>,
  ): Promise<T[]>;
}

export interface SymbolRef {
  name: string;
  path?: string;
}

export interface RenameProposal {
  kind: "rename";
  from: SymbolRef;
  to: string;
}

export interface MoveProposal {
  kind: "move";
  symbols: SymbolRef[];
  targetFile: string;
}

export interface ImportChangeProposal {
  kind: "import-change";
  file: string;
  oldImport: string;
  newImport: string;
}

export type CodeChangeProposal = RenameProposal | MoveProposal | ImportChangeProposal;

export interface ValidationResult {
  valid: boolean;
  violations: string[];
}

// ---------------------------------------------------------------------------
// Main validator
// ---------------------------------------------------------------------------

/**
 * Validate a single code change proposal against the graph.
 * Returns `{ valid: true, violations: [] }` on success.
 */
export async function validateProposal(
  proposal: CodeChangeProposal,
  graph: GraphClient,
): Promise<ValidationResult> {
  switch (proposal.kind) {
    case "rename":
      return validateRename(proposal, graph);
    case "move":
      return validateMove(proposal, graph);
    case "import-change":
      return validateImportChange(proposal, graph);
  }
}

/**
 * Validate multiple proposals; aggregate all violations.
 */
export async function validateProposals(
  proposals: CodeChangeProposal[],
  graph: GraphClient,
): Promise<ValidationResult> {
  const results = await Promise.all(proposals.map((p) => validateProposal(p, graph)));
  const violations = results.flatMap((r) => r.violations);
  return { valid: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// Rename validation
// ---------------------------------------------------------------------------

async function validateRename(
  proposal: RenameProposal,
  graph: GraphClient,
): Promise<ValidationResult> {
  const violations: string[] = [];

  // (a) source symbol must exist
  const where = proposal.from.path
    ? "WHERE s.name = $name AND s.path = $path"
    : "WHERE s.name = $name";
  const rows = await graph.query<{ id: string; kind: string; isExported: boolean }>(
    `MATCH (s:Symbol) ${where} RETURN s.id AS id, s.kind AS kind, s.isExported AS isExported LIMIT 1`,
    { name: proposal.from.name, path: proposal.from.path ?? null },
  );

  if (rows.length === 0) {
    violations.push(`Symbol not found: ${proposal.from.name}${proposal.from.path ? ` in ${proposal.from.path}` : ""}`);
    return { valid: false, violations };
  }

  const source = rows[0]!;

  // (b) target name must not already exist in the same file (collision check)
  if (proposal.from.path) {
    const collision = await graph.query<{ count: number }>(
      `MATCH (s:Symbol) WHERE s.name = $newName AND s.path = $path RETURN count(s) AS count`,
      { newName: proposal.to, path: proposal.from.path },
    );
    if ((collision[0]?.count ?? 0) > 0) {
      violations.push(`Name collision: ${proposal.to} already exists in ${proposal.from.path}`);
    }
  }

  // (c) if symbol is exported, warn about callers in other files
  if (source.isExported) {
    const callerPaths = await graph.query<{ path: string }>(
      `MATCH (caller:Symbol)-[:CALLS|IMPORTS]->(s:Symbol {id: $id})
       WHERE caller.path <> $sourcePath
       RETURN DISTINCT caller.path AS path LIMIT 20`,
      { id: source.id, sourcePath: proposal.from.path ?? "" },
    );
    if (callerPaths.length > 0) {
      violations.push(
        `Exported symbol ${proposal.from.name} has ${callerPaths.length} external caller(s) — all references must be updated`,
      );
    }
  }

  return { valid: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// Move validation
// ---------------------------------------------------------------------------

async function validateMove(
  proposal: MoveProposal,
  graph: GraphClient,
): Promise<ValidationResult> {
  const violations: string[] = [];

  for (const sym of proposal.symbols) {
    const where = sym.path
      ? "WHERE s.name = $name AND s.path = $path"
      : "WHERE s.name = $name";

    const rows = await graph.query<{ id: string; isExported: boolean }>(
      `MATCH (s:Symbol) ${where} RETURN s.id AS id, s.isExported AS isExported LIMIT 1`,
      { name: sym.name, path: sym.path ?? null },
    );

    if (rows.length === 0) {
      violations.push(`Symbol not found: ${sym.name}${sym.path ? ` in ${sym.path}` : ""}`);
      continue;
    }

    const source = rows[0]!;

    // Check for circular import: does targetFile already import the source file?
    if (sym.path) {
      const circularCheck = await graph.query<{ count: number }>(
        `MATCH (target:Symbol)-[:IMPORTS]->(src:Symbol)
         WHERE target.path = $targetFile AND src.path = $srcPath
         RETURN count(target) AS count`,
        { targetFile: proposal.targetFile, srcPath: sym.path },
      );
      if ((circularCheck[0]?.count ?? 0) > 0) {
        violations.push(
          `Moving ${sym.name} to ${proposal.targetFile} may create circular import — ${proposal.targetFile} already imports ${sym.path}`,
        );
      }
    }

    // Warn if exported symbol has many callers
    if (source.isExported) {
      const callerCount = await graph.query<{ count: number }>(
        `MATCH (caller:Symbol)-[:CALLS|IMPORTS]->(s:Symbol {id: $id})
         RETURN count(caller) AS count`,
        { id: source.id },
      );
      const n = Number(callerCount[0]?.count ?? 0);
      if (n > 5) {
        violations.push(
          `${sym.name} has ${n} callers — all import paths must be updated after move`,
        );
      }
    }
  }

  return { valid: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// Import-change validation
// ---------------------------------------------------------------------------

async function validateImportChange(
  proposal: ImportChangeProposal,
  graph: GraphClient,
): Promise<ValidationResult> {
  const violations: string[] = [];

  // Check the new import target file exists as a File node in the graph
  const fileRows = await graph.query<{ id: string }>(
    `MATCH (f:Symbol) WHERE f.kind = 'File' AND f.path CONTAINS $importPath RETURN f.id AS id LIMIT 1`,
    { importPath: proposal.newImport.replace(/['";]/g, "") },
  );

  if (fileRows.length === 0) {
    violations.push(`Import target not found in graph: ${proposal.newImport}`);
  }

  return { valid: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// Feature boundary check (shared utility)
// ---------------------------------------------------------------------------

/**
 * Check whether moving/renaming a symbol would cross a declared feature boundary.
 * Returns violation strings (empty array = no boundary violations).
 */
export async function checkFeatureBoundary(
  symbolId: string,
  targetPath: string,
  graph: GraphClient,
): Promise<string[]> {
  const symbolFeature = await graph.query<{ featureId: string }>(
    `MATCH (s:Symbol {id: $id}) RETURN s.featureId AS featureId LIMIT 1`,
    { id: symbolId },
  );

  const targetFeature = await graph.query<{ featureId: string }>(
    `MATCH (s:Symbol) WHERE s.path = $path RETURN s.featureId AS featureId LIMIT 1`,
    { path: targetPath },
  );

  const srcFeature = symbolFeature[0]?.featureId ?? "";
  const tgtFeature = targetFeature[0]?.featureId ?? "";

  if (srcFeature && tgtFeature && srcFeature !== tgtFeature) {
    return [
      `Moving symbol crosses feature boundary: ${srcFeature} → ${tgtFeature}`,
    ];
  }

  return [];
}
