import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

/**
 * `getRepositoryPath` keeps every storage path inside its owner's directory.
 * Imported cache-busted: other test files replace `lib/git/storage.config`
 * with a stub through a process-wide module mock
 */
const { getRepositoryPath, gitStorageConfig } = (await import(
  `./storage.config.ts?real=${"paths"}`
)) as typeof import("./storage.config");

const { InvalidRepositoryPathError } = await import("./pathSegments");

describe("getRepositoryPath", () => {
  const base = resolve(gitStorageConfig.repositoriesPath);

  test("builds {base}/{owner}/{slug}.git", () => {
    expect(getRepositoryPath("alice", "site")).toBe(
      join(base, "alice", "site.git"),
    );
    expect(getRepositoryPath("someone@example.com", "site")).toBe(
      join(base, "someone@example.com", "site.git"),
    );
  });

  test("throws rather than leave the owner's directory", () => {
    for (const [owner, repo] of [
      ["victim", "../other/site"],
      ["victim", "../../etc/passwd"],
      ["..", "site"],
      ["victim/..", "site"],
      ["/abs", "site"],
      ["victim", "/abs"],
      ["victim", ".."],
      ["", "site"],
      ["victim", ""],
      ["victim", "a\\b"],
    ] as const)
      expect(() => getRepositoryPath(owner, repo)).toThrow(
        InvalidRepositoryPathError,
      );
  });
});
