import { bench, describe } from "vitest";
import { buildEmbeddingInput } from "@codegraph/ingestion";
import type { GraphNode } from "@codegraph/shared";

// Representative node shapes mirroring what the extractor emits

const functionNode: GraphNode = {
  id: "bench::src/services/userService.ts::getUser",
  repoId: "bench",
  kind: "Function",
  name: "getUser",
  relativePath: "src/services/userService.ts",
  startLine: 10,
  endLine: 20,
  signature: "async function getUser(id: string): Promise<User>",
  leadingComment: "Fetches a user record by primary key. Throws NotFoundError if absent.",
};

const componentNode: GraphNode = {
  id: "bench::src/components/Card.tsx::Card",
  repoId: "bench",
  kind: "Component",
  name: "Card",
  relativePath: "src/components/Card.tsx",
  startLine: 7,
  endLine: 14,
  signature: "(props: CardProps) => JSX.Element",
  leadingComment: "",
};

const interfaceNode: GraphNode = {
  id: "bench::src/types.ts::UserProfile",
  repoId: "bench",
  kind: "Interface",
  name: "UserProfile",
  relativePath: "src/types.ts",
  startLine: 1,
  endLine: 8,
  signature: "interface UserProfile { id: string; name: string; email: string; role: Role; }",
  leadingComment: "Core user data returned by the API layer.",
};

const minimalNode: GraphNode = {
  id: "bench::src/utils/math.ts::add",
  repoId: "bench",
  kind: "Function",
  name: "add",
  relativePath: "src/utils/math.ts",
  startLine: 1,
  endLine: 1,
  signature: undefined,
  leadingComment: undefined,
};

// ── buildEmbeddingInput ──────────────────────────────────────────────────────

describe("buildEmbeddingInput", () => {
  bench("function node (with signature + comment)", () => {
    buildEmbeddingInput(functionNode);
  });

  bench("component node (signature only)", () => {
    buildEmbeddingInput(componentNode);
  });

  bench("interface node (long signature + comment)", () => {
    buildEmbeddingInput(interfaceNode);
  });

  bench("minimal node (no signature, no comment)", () => {
    buildEmbeddingInput(minimalNode);
  });

  bench("batch of 100 nodes", () => {
    for (let i = 0; i < 100; i++) {
      buildEmbeddingInput(i % 2 === 0 ? functionNode : componentNode);
    }
  });
});
