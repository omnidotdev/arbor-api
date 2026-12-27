import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * `getRepositoryPath` keeps every storage path inside its owner's directory.
 * Imported cache-busted: other test files replace `lib/git/storage.config`
 * with a stub through a process-wide module mock
 */
const {
  getRepositoryPath,
  getRepositorySize,
  gitStorageConfig,
  invalidateRepositorySizeCache,
} = (await import(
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
      ["_id", "site"],
    ] as const)
      expect(() => getRepositoryPath(owner, repo)).toThrow(
        InvalidRepositoryPathError,
      );
  });
});

describe("repository size cache", () => {
  test("is kept under the repository's id, wherever its storage is", async () => {
    const root = mkdtempSync(join(tmpdir(), "arbor-size-"));
    const previous = gitStorageConfig.repositoriesPath;
    gitStorageConfig.repositoriesPath = root;
    try {
      const id = "0b0f7d5e-3c1a-4c53-9a55-0d8f7a3b2c1d";
      const before = { owner: "alice", name: "site" };
      const after = { owner: "alice", name: "renamed" };
      const write = (name: string, bytes: number) => {
        mkdirSync(join(root, "alice", `${name}.git`), { recursive: true });
        writeFileSync(
          join(root, "alice", `${name}.git`, "pack"),
          "x".repeat(bytes),
        );
      };
      write("site", 10);
      expect(await getRepositorySize(id, before)).toBe(10);

      // Another repository now at the first one's old path is measured itself
      write("site", 99);
      expect(await getRepositorySize("other", before)).toBe(99);

      // A push after a rename drops the one cached size there is
      write("renamed", 20);
      expect(await getRepositorySize(id, after)).toBe(10);
      invalidateRepositorySizeCache(id);
      expect(await getRepositorySize(id, after)).toBe(20);
    } finally {
      gitStorageConfig.repositoriesPath = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
