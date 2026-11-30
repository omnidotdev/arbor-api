import { describe, expect, test } from "bun:test";

import { graphLevelValue, tierValue } from "./values";

describe("tierValue", () => {
  test("reads a known string tier", () => {
    expect(tierValue("pro")).toBe("pro");
    expect(tierValue(" Team ")).toBe("team");
  });

  test("is free for an absent, unknown, numeric, or boolean value", () => {
    expect(tierValue(undefined)).toBe("free");
    expect(tierValue(null)).toBe("free");
    expect(tierValue("platinum")).toBe("free");
    expect(tierValue(2)).toBe("free");
    expect(tierValue(true)).toBe("free");
  });
});

describe("graphLevelValue", () => {
  test("reads the numeric level Aether sends and its string form", () => {
    expect(graphLevelValue(2)).toBe(2);
    expect(graphLevelValue(0)).toBe(0);
    expect(graphLevelValue("1")).toBe(1);
  });

  test("is null for an absent, blank, boolean, negative, or garbage value", () => {
    expect(graphLevelValue(undefined)).toBeNull();
    expect(graphLevelValue(null)).toBeNull();
    expect(graphLevelValue("")).toBeNull();
    expect(graphLevelValue(true)).toBeNull();
    expect(graphLevelValue(-1)).toBeNull();
    expect(graphLevelValue(1.5)).toBeNull();
    expect(graphLevelValue("lots")).toBeNull();
  });
});
