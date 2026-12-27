import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import git from "isomorphic-git";

/**
 * Committing files without a push: request validation, and the in-process
 * backend against a real bare repository (the path local development takes;
 * arbor-git has its own tests for the same contract)
 */

const REPOS = mkdtempSync(join(tmpdir(), "arbor-commit-files-"));
const repoPath = (owner: string, repo: string) =>
  join(REPOS, owner, `${repo}.git`);

// Bun module mocks are process-wide, so this file points storage at its own
// directory and loads commitFiles fresh against that
mock.module("lib/git/storage.config", () => ({
  gitStorageConfig: {
    repositoriesPath: REPOS,
    maxRepoSize: 1024 * 1024 * 1024,
    maxPushSize: 256 * 1024 * 1024,
    defaultBranch: "master",
  },
  getRepositoryPath: repoPath,
  ensureReposDirectory: async () => {},
  ensureOwnerDirectory: async () => {},
  getRepositorySize: async () => 0,
  getOrganizationStorageBytes: async () => 0,
  invalidateRepositorySizeCache: () => {},
}));

const {
  CommitFilesError,
  MAX_COMMIT_FILES,
  MAX_COMMIT_FILE_BYTES,
  MAX_COMMIT_TOTAL_BYTES,
  branchNameProblem,
  commitFiles,
  commitFilesProblem,
}: typeof import("./commitFiles") = await import(
  `./commitFiles.ts?real=${"commitFilesTest"}`
);

import type { CommitFilesInput } from "./commitFiles";

const AUTHOR = { name: "Halcyon", email: "halcyon@example.test" };
const SHA = "a".repeat(40);

const request = (overrides: Partial<CommitFilesInput> = {}) => ({
  branch: "halcyon/fix",
  parentOid: SHA,
  expectedRefOid: null,
  message: "Fix the heading",
  author: AUTHOR,
  files: [{ path: "index.html", content: Buffer.from("<h1>hi</h1>") }],
  ...overrides,
});

afterAll(() => rmSync(REPOS, { recursive: true, force: true }));

describe("commitFilesProblem", () => {
  test("accepts a well-formed request", () => {
    expect(commitFilesProblem(request())).toBeNull();
  });

  test("refuses unsafe or unnormalized paths", () => {
    for (const path of [
      "",
      "/etc/passwd",
      "dir/",
      "a//b",
      "./a",
      "a/../b",
      ".git/config",
      "sub/.GIT/hooks/pre-receive",
      "a\\b",
      "a\0b",
    ])
      expect(
        commitFilesProblem(
          request({ files: [{ path, content: Buffer.from("x") }] }),
        ),
      ).not.toBeNull();
  });

  test("refuses a path twice, or a path that is also another's directory", () => {
    expect(
      commitFilesProblem(
        request({
          files: [
            { path: "a.txt", content: Buffer.from("1") },
            { path: "a.txt", delete: true },
          ],
        }),
      ),
    ).toContain("appears twice");
    expect(
      commitFilesProblem(
        request({
          files: [
            { path: "docs", content: Buffer.from("1") },
            { path: "docs/index.md", content: Buffer.from("2") },
          ],
        }),
      ),
    ).toContain("conflicts with");
  });

  test("caps the number of files and the size of each", () => {
    const many = Array.from({ length: MAX_COMMIT_FILES + 1 }, (_, i) => ({
      path: `f${i}.txt`,
      content: Buffer.from("x"),
    }));
    expect(commitFilesProblem(request({ files: many }))).toContain("At most");
    expect(
      commitFilesProblem(
        request({
          files: [
            {
              path: "big.bin",
              content: Buffer.alloc(MAX_COMMIT_FILE_BYTES + 1),
            },
          ],
        }),
      ),
    ).toContain("larger than");
    expect(
      commitFilesProblem(
        request({
          files: [
            { path: "max.bin", content: Buffer.alloc(MAX_COMMIT_FILE_BYTES) },
          ],
        }),
      ),
    ).toBeNull();
  });

  test("takes a large lockfile, and caps the commit's total", () => {
    const MIB = 1024 * 1024;
    expect(MAX_COMMIT_FILE_BYTES).toBe(16 * MIB);
    expect(MAX_COMMIT_TOTAL_BYTES).toBe(24 * MIB);

    // A full-size file plus the rest of the total is exactly at the cap
    expect(
      commitFilesProblem(
        request({
          files: [
            {
              path: "package-lock.json",
              content: Buffer.alloc(MAX_COMMIT_FILE_BYTES),
            },
            {
              path: "rest.bin",
              content: Buffer.alloc(
                MAX_COMMIT_TOTAL_BYTES - MAX_COMMIT_FILE_BYTES,
              ),
            },
          ],
        }),
      ),
    ).toBeNull();

    // Two full-size files: each within its cap, together over the total
    expect(
      commitFilesProblem(
        request({
          files: [
            { path: "a.bin", content: Buffer.alloc(MAX_COMMIT_FILE_BYTES) },
            { path: "b.bin", content: Buffer.alloc(MAX_COMMIT_FILE_BYTES) },
          ],
        }),
      ),
    ).toContain(`at most ${MAX_COMMIT_TOTAL_BYTES} bytes`);
  });

  test("refuses bad commits, heads, messages and authors", () => {
    expect(commitFilesProblem(request({ parentOid: "abc" }))).not.toBeNull();
    expect(
      commitFilesProblem(request({ expectedRefOid: "HEAD" })),
    ).not.toBeNull();
    expect(commitFilesProblem(request({ message: "  " }))).not.toBeNull();
    expect(
      commitFilesProblem(request({ author: { name: "x", email: "a>b" } })),
    ).not.toBeNull();
  });
});

describe("branchNameProblem", () => {
  test("accepts ordinary branch names", () => {
    for (const branch of ["master", "halcyon/site/abcd1234", "fix-typo_2"])
      expect(branchNameProblem(branch)).toBeNull();
  });

  test("refuses names git refuses, and full refs", () => {
    for (const branch of [
      "",
      "refs/heads/x",
      "a..b",
      "a b",
      "x.lock",
      "a/.hidden",
      "a~1",
      "a^",
      "a:b",
      "a@{1}",
      "trailing/",
    ])
      expect(branchNameProblem(branch)).not.toBeNull();
  });
});

describe("commitFiles in process", () => {
  const owner = "acme";
  const repo = "site";
  let gitdir: string;
  let root: string;

  const readFile = async (ref: string, filepath: string) => {
    const oid = await git.resolveRef({ fs, gitdir, ref });
    try {
      const { blob } = await git.readBlob({ fs, gitdir, oid, filepath });
      return Buffer.from(blob).toString("utf8");
    } catch {
      return null;
    }
  };

  beforeEach(async () => {
    gitdir = repoPath(owner, repo);
    rmSync(gitdir, { recursive: true, force: true });
    await git.init({ fs, gitdir, bare: true, defaultBranch: "master" });
    const blob = (text: string) =>
      git.writeBlob({ fs, gitdir, blob: Buffer.from(text) });
    const docs = await git.writeTree({
      fs,
      gitdir,
      tree: [
        {
          mode: "100644",
          path: "guide.md",
          oid: await blob("guide"),
          type: "blob",
        },
      ],
    });
    const tree = await git.writeTree({
      fs,
      gitdir,
      tree: [
        {
          mode: "100644",
          path: "index.html",
          oid: await blob("<h1>old</h1>"),
          type: "blob",
        },
        { mode: "040000", path: "docs", oid: docs, type: "tree" },
      ],
    });
    const signature = { ...AUTHOR, timestamp: 0, timezoneOffset: 0 };
    root = await git.writeCommit({
      fs,
      gitdir,
      commit: {
        tree,
        parent: [],
        author: signature,
        committer: signature,
        message: "root\n",
      },
    });
    await git.writeRef({ fs, gitdir, ref: "refs/heads/master", value: root });
  });

  test("creates a branch from a base commit, leaving the base alone", async () => {
    const result = await commitFiles(
      owner,
      repo,
      request({
        parentOid: root,
        files: [
          { path: "index.html", content: Buffer.from("<h1>new</h1>") },
          { path: "assets/site.css", content: Buffer.from("body{}") },
        ],
      }),
    );

    expect(result.status).toBe("committed");
    expect(
      await git.resolveRef({ fs, gitdir, ref: "refs/heads/halcyon/fix" }),
    ).toBe(result.commitOid as string);
    expect(await readFile("refs/heads/halcyon/fix", "index.html")).toBe(
      "<h1>new</h1>",
    );
    expect(await readFile("refs/heads/halcyon/fix", "assets/site.css")).toBe(
      "body{}",
    );
    expect(await readFile("refs/heads/halcyon/fix", "docs/guide.md")).toBe(
      "guide",
    );
    expect(await readFile("refs/heads/master", "index.html")).toBe(
      "<h1>old</h1>",
    );

    const { commit } = await git.readCommit({
      fs,
      gitdir,
      oid: result.commitOid as string,
    });
    expect(commit.parent).toEqual([root]);
    expect(commit.author.name).toBe("Halcyon");
  });

  test("refuses to create a branch that exists", async () => {
    expect(
      (
        await commitFiles(
          owner,
          repo,
          request({ branch: "master", parentOid: root }),
        )
      ).status,
    ).toBe("ref-exists");
  });

  test("adds to a branch only while it still points at the expected head", async () => {
    const first = await commitFiles(owner, repo, request({ parentOid: root }));
    const tip = first.commitOid as string;

    const second = await commitFiles(
      owner,
      repo,
      request({
        parentOid: tip,
        expectedRefOid: tip,
        files: [{ path: "docs/guide.md", delete: true }],
      }),
    );
    expect(second.status).toBe("committed");
    expect(
      await readFile("refs/heads/halcyon/fix", "docs/guide.md"),
    ).toBeNull();

    // A writer that read the branch before the second commit loses the race
    const stale = await commitFiles(
      owner,
      repo,
      request({
        parentOid: tip,
        expectedRefOid: tip,
        files: [{ path: "late.txt", content: Buffer.from("late") }],
      }),
    );
    expect(stale.status).toBe("ref-moved");
    expect(
      await git.resolveRef({ fs, gitdir, ref: "refs/heads/halcyon/fix" }),
    ).toBe(second.commitOid as string);
  });

  test("reports an empty change without writing a commit", async () => {
    const result = await commitFiles(
      owner,
      repo,
      request({
        parentOid: root,
        files: [{ path: "index.html", content: Buffer.from("<h1>old</h1>") }],
      }),
    );
    expect(result).toEqual({ commitOid: null, status: "unchanged" });
    await expect(
      git.resolveRef({ fs, gitdir, ref: "refs/heads/halcyon/fix" }),
    ).rejects.toThrow();
  });

  test("refuses a missing parent, a missing file to delete, and a path through a file", async () => {
    await expect(
      commitFiles(owner, repo, request({ parentOid: "b".repeat(40) })),
    ).rejects.toBeInstanceOf(CommitFilesError);
    await expect(
      commitFiles(
        owner,
        repo,
        request({ parentOid: root, files: [{ path: "nope", delete: true }] }),
      ),
    ).rejects.toThrow("does not exist");
    await expect(
      commitFiles(
        owner,
        repo,
        request({
          parentOid: root,
          files: [{ path: "index.html/x", content: Buffer.from("x") }],
        }),
      ),
    ).rejects.toThrow("runs through a file");
  });
});
