import { describe, expect, it } from "vitest";
import { type GraphEdge, type GraphNode } from "@codegraph/shared";
import { resolveEdges } from "../src/extractors/resolve.js";

/**
 * Spot-tests for `resolveEdges`'s path-alias support. Camwatcher (and most modern
 * Vite/Next/TS apps) write imports like `import Foo from "@/components/Foo"`. Without
 * alias resolution every one of these is dropped, leaving `IMPORTS = 0` on the graph
 * and breaking blast_radius / get_dependencies / get_file_context. These tests pin the
 * happy paths so the feature can't silently regress.
 */
describe("resolveEdges path aliases", () => {
  const fileNode = (path: string): GraphNode => ({
    id: `fixture:File:${path}#1`,
    kind: "File",
    repoId: "fixture",
    name: path.split("/").pop() ?? path,
    path,
    lineStart: 1,
    lineEnd: 1,
  });

  it("resolves @/components/Foo against tsconfig paths", () => {
    const importEdge: GraphEdge = {
      kind: "IMPORTS",
      fromId: "fixture:File:src/App.tsx#1",
      toId: "",
      fromPath: "src/App.tsx",
      unresolvedTargetName: "@/components/Foo",
    };
    const { resolved, dropped } = resolveEdges({
      repoId: "fixture",
      nodes: [fileNode("src/App.tsx"), fileNode("src/components/Foo.tsx")],
      edges: [importEdge],
      knownFilePaths: new Set(["src/App.tsx", "src/components/Foo.tsx"]),
      tsconfigPaths: {
        baseUrl: ".",
        paths: { "@/*": ["src/*"] },
      },
    });
    expect(dropped).toBe(0);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.toPath).toBe("src/components/Foo.tsx");
  });

  it("resolves bare-alias imports without a wildcard", () => {
    const importEdge: GraphEdge = {
      kind: "IMPORTS",
      fromId: "fixture:File:src/index.ts#1",
      toId: "",
      fromPath: "src/index.ts",
      unresolvedTargetName: "@config",
    };
    const { resolved } = resolveEdges({
      repoId: "fixture",
      nodes: [fileNode("src/index.ts"), fileNode("src/config.ts")],
      edges: [importEdge],
      knownFilePaths: new Set(["src/index.ts", "src/config.ts"]),
      tsconfigPaths: {
        baseUrl: ".",
        paths: { "@config": ["src/config.ts"] },
      },
    });
    expect(resolved[0]?.toPath).toBe("src/config.ts");
  });

  it("picks the longest matching alias pattern", () => {
    // Both `@/*` and `@/components/*` could match `@/components/Foo`. TS resolves to
    // the longest pattern; we mirror that so a project with a more specific alias
    // doesn't accidentally hit a shorter one.
    const importEdge: GraphEdge = {
      kind: "IMPORTS",
      fromId: "fixture:File:src/App.tsx#1",
      toId: "",
      fromPath: "src/App.tsx",
      unresolvedTargetName: "@/components/Foo",
    };
    const { resolved } = resolveEdges({
      repoId: "fixture",
      nodes: [
        fileNode("src/App.tsx"),
        fileNode("src/components/Foo.tsx"),
        fileNode("lib/components/Foo.tsx"),
      ],
      edges: [importEdge],
      knownFilePaths: new Set([
        "src/App.tsx",
        "src/components/Foo.tsx",
        "lib/components/Foo.tsx",
      ]),
      tsconfigPaths: {
        baseUrl: ".",
        paths: {
          "@/*": ["src/*"],
          "@/components/*": ["lib/components/*"],
        },
      },
    });
    expect(resolved[0]?.toPath).toBe("lib/components/Foo.tsx");
  });

  it("falls back to relative resolution when the alias misses", () => {
    const importEdge: GraphEdge = {
      kind: "IMPORTS",
      fromId: "fixture:File:src/App.tsx#1",
      toId: "",
      fromPath: "src/App.tsx",
      unresolvedTargetName: "./util",
    };
    const { resolved, dropped } = resolveEdges({
      repoId: "fixture",
      nodes: [fileNode("src/App.tsx"), fileNode("src/util.ts")],
      edges: [importEdge],
      knownFilePaths: new Set(["src/App.tsx", "src/util.ts"]),
      tsconfigPaths: {
        baseUrl: ".",
        paths: { "@/*": ["src/*"] },
      },
    });
    expect(dropped).toBe(0);
    expect(resolved[0]?.toPath).toBe("src/util.ts");
  });

  it("drops third-party imports that don't match any alias", () => {
    const importEdge: GraphEdge = {
      kind: "IMPORTS",
      fromId: "fixture:File:src/App.tsx#1",
      toId: "",
      fromPath: "src/App.tsx",
      unresolvedTargetName: "react",
    };
    const { resolved, dropped } = resolveEdges({
      repoId: "fixture",
      nodes: [fileNode("src/App.tsx")],
      edges: [importEdge],
      knownFilePaths: new Set(["src/App.tsx"]),
      tsconfigPaths: {
        baseUrl: ".",
        paths: { "@/*": ["src/*"] },
      },
    });
    expect(dropped).toBe(1);
    expect(resolved).toHaveLength(0);
  });
});
