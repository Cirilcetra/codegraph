import { describe, expect, it } from "vitest";
import { compareSemver } from "../src/commands/update.js";

describe("compareSemver", () => {
  it("orders major.minor.patch", () => {
    expect(compareSemver("0.1.3", "0.1.4")).toBeLessThan(0);
    expect(compareSemver("0.1.4", "0.1.3")).toBeGreaterThan(0);
    expect(compareSemver("0.1.7", "0.1.7")).toBe(0);
  });

  it("ignores pre-release suffix for comparison", () => {
    expect(compareSemver("1.0.0-beta.1", "1.0.0")).toBe(0);
  });
});
