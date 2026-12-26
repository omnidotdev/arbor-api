import { describe, expect, test } from "bun:test";

import {
  InvalidRepositoryPathError,
  assertRepositoryPathSegments,
  isSafePathSegment,
  isValidRepositorySlug,
} from "./pathSegments";

describe("isValidRepositorySlug", () => {
  test("accepts plain identifiers", () => {
    for (const slug of ["site", "my-repo", "a.b_c-1", "A1", "site-keystone"])
      expect(isValidRepositorySlug(slug)).toBe(true);
  });

  test("refuses separators, traversal and leading punctuation", () => {
    for (const slug of [
      "",
      ".",
      "..",
      ".git",
      "../victim/site",
      "a/b",
      "a\\b",
      "-x",
      "_x",
      "a b",
      "a\0b",
      null,
      42,
    ])
      expect(isValidRepositorySlug(slug)).toBe(false);
  });
});

describe("isSafePathSegment", () => {
  test("accepts usernames, email addresses included", () => {
    for (const owner of ["alice", "someone+tag@example.com", "a.b", "..a"])
      expect(isSafePathSegment(owner)).toBe(true);
  });

  test("refuses anything that could leave the segment", () => {
    for (const owner of ["", ".", "..", "a/b", "../x", "a\\b", "a\0b", null])
      expect(isSafePathSegment(owner)).toBe(false);
  });

  test("refuses the git backend's hooks directory as an owner", () => {
    expect(isSafePathSegment(".arbor-hooks")).toBe(false);
  });

  test("assertRepositoryPathSegments throws on either bad segment", () => {
    expect(() => assertRepositoryPathSegments("..", "site")).toThrow(
      InvalidRepositoryPathError,
    );
    expect(() =>
      assertRepositoryPathSegments("victim", "../other/site"),
    ).toThrow(InvalidRepositoryPathError);
    expect(() => assertRepositoryPathSegments("alice", "site")).not.toThrow();
  });
});
