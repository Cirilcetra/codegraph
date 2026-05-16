import { describe, expect, it } from "vitest";
import { validateReadOnlyCypher } from "../src/cypher-guard.js";

describe("validateReadOnlyCypher", () => {
  it("accepts simple MATCH ... RETURN", () => {
    const r = validateReadOnlyCypher("MATCH (n:File) RETURN n.path LIMIT 10");
    expect(r.ok).toBe(true);
  });

  it("accepts OPTIONAL MATCH and WITH chains", () => {
    const r = validateReadOnlyCypher(
      "MATCH (a:Function) WITH a OPTIONAL MATCH (a)-[:CALLS]->(b) RETURN a.name, b.name",
    );
    expect(r.ok).toBe(true);
  });

  it("rejects CREATE", () => {
    const r = validateReadOnlyCypher("CREATE (n:File {path:'x'}) RETURN n");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/MATCH|CREATE/);
  });

  it("rejects DELETE even when buried after a MATCH", () => {
    const r = validateReadOnlyCypher("MATCH (n:File) DELETE n");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/DELETE/);
  });

  it("rejects SET", () => {
    const r = validateReadOnlyCypher("MATCH (n:File) SET n.path = 'x' RETURN n");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/SET/);
  });

  it("rejects MERGE", () => {
    const r = validateReadOnlyCypher("MERGE (n:File {path:'a'}) RETURN n");
    expect(r.ok).toBe(false);
  });

  it("rejects multiple statements", () => {
    const r = validateReadOnlyCypher("MATCH (n) RETURN n; MATCH (m) RETURN m");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/Multiple/);
  });

  it("allows a single trailing semicolon", () => {
    const r = validateReadOnlyCypher("MATCH (n:File) RETURN n.path;");
    expect(r.ok).toBe(true);
  });

  it("rejects CALL { ... } subqueries", () => {
    const r = validateReadOnlyCypher("MATCH (n) CALL { WITH n RETURN n } RETURN n");
    expect(r.ok).toBe(false);
  });

  it("rejects procedure CALLs", () => {
    const r = validateReadOnlyCypher("CALL db.indexes() YIELD label RETURN label");
    expect(r.ok).toBe(false);
  });

  it("ignores forbidden keywords inside string literals", () => {
    const r = validateReadOnlyCypher(
      "MATCH (n:File) WHERE n.path = 'I will DELETE you later' RETURN n",
    );
    expect(r.ok).toBe(true);
  });

  it("ignores forbidden keywords inside line comments", () => {
    const r = validateReadOnlyCypher("MATCH (n:File) // CREATE was the old way\nRETURN n");
    expect(r.ok).toBe(true);
  });

  it("rejects empty input", () => {
    expect(validateReadOnlyCypher("").ok).toBe(false);
    expect(validateReadOnlyCypher("   ").ok).toBe(false);
  });
});
