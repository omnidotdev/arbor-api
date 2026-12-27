import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

/**
 * Access gates for the MCP tool surface.
 *
 * Every tool reaches a repository through one of these three gates, so they are
 * where a token's scope is enforced. The repository lookup and the user-level
 * read/write checks are stubbed at the `lib/git` boundary; what is under test is
 * that a confined or read-only credential is refused even when its owning user
 * would be allowed.
 */

const state: {
  repo: {
    id: string;
    visibility: "public" | "private";
    ownerId: string;
    organizationId: string | null;
  } | null;
  canRead: boolean;
  canWrite: boolean;
  /** The path `repo` moved away from, when it is no longer where it was */
  formerPath: string | null;
} = { repo: null, canRead: true, canWrite: true, formerPath: null };

// Bun module mocks are process-wide and outlive this file, so every stub
// carries the real module's other exports: a later file importing any of
// them still links. Loaded cache-busted so it is the real module even when
// another file mocked the specifier first
const realGit: typeof import("lib/git") = {
  ...(await import(`../git/index.ts?real=${"gates"}`)),
};

mock.module("lib/git", () => ({
  ...realGit,
  resolveRepositoryRedirect: async (owner: string, repo: string) =>
    state.formerPath === `${owner}/${repo}`
      ? { owner: "bob", repo: "moved" }
      : null,
  resolveRepositorySummary: async (owner: string, repo: string) =>
    state.repo &&
    (!state.formerPath || `${owner}/${repo}` === "bob/moved") && {
      ...state.repo,
      slug: repo,
      storageKey: null,
      owner: { username: owner },
    },
  canReadRepository: async () => state.canRead,
  canWriteRepository: async () => state.canWrite,
}));

// Bun module mocks are process-wide and outlive this file, so put the real
// exports back for the files that run after it. They are copied before any
// mock, since a mock also rewrites an already loaded module's live exports
afterAll(() => {
  mock.module("lib/git", () => realGit);
});

mock.module("lib/db/db", () => ({
  dbPool: {
    query: {
      repositoryTable: {
        findFirst: async () => state.repo,
      },
    },
  },
}));

const {
  callerMayRead,
  gateCreate,
  gateRead,
  gateRefWrite,
  gateWrite,
  gateWriteByRepositoryId,
} = await import("./gates");

import type { McpCaller } from "./auth";

/** Build a caller with the given scope; repository ids carry no ref/path limits */
const makeCaller = (
  permission: "read" | "write",
  repositoryIds: string[] | null,
): McpCaller =>
  ({
    user: { id: "user-1" },
    agent: null,
    scope: {
      permission,
      repositories:
        repositoryIds === null
          ? null
          : repositoryIds.map((repositoryId) => ({
              repositoryId,
              refPatterns: null,
              pathPatterns: null,
            })),
    },
  }) as unknown as McpCaller;

/** Build a write caller confined to a ref pattern in a repository */
const makeRefCaller = (
  repositoryId: string,
  refPatterns: string[],
): McpCaller =>
  ({
    user: { id: "user-1" },
    agent: null,
    scope: {
      permission: "write",
      repositories: [{ repositoryId, refPatterns, pathPatterns: null }],
    },
  }) as unknown as McpCaller;

beforeEach(() => {
  state.repo = {
    id: "repo-1",
    visibility: "private",
    ownerId: "user-1",
    organizationId: null,
  };
  state.canRead = true;
  state.canWrite = true;
  state.formerPath = null;
});

describe("a repository that moved", () => {
  beforeEach(() => {
    state.formerPath = "alice/repo";
  });

  test("is found by its former path", async () => {
    for (const gate of [gateRead, gateWrite])
      expect(
        await gate(makeCaller("write", null), "alice", "repo"),
      ).toMatchObject({
        id: "repo-1",
        slug: "moved",
        owner: { username: "bob" },
      });
  });

  test("is held to the same access as at its own path", async () => {
    state.canRead = false;
    state.canWrite = false;
    const unconfined = makeCaller("write", null);
    expect(await gateRead(unconfined, "alice", "repo")).toBeNull();
    expect(await gateWrite(unconfined, "alice", "repo")).toBeNull();

    state.canRead = true;
    state.canWrite = true;
    const elsewhere = makeCaller("write", ["other-repo"]);
    expect(await gateRead(elsewhere, "alice", "repo")).toBeNull();
    expect(await gateWrite(elsewhere, "alice", "repo")).toBeNull();
  });

  test("leaves other paths unknown", async () => {
    expect(
      await gateRead(makeCaller("write", null), "alice", "other"),
    ).toBeNull();
  });
});

describe("gateRead", () => {
  test("allows an unconfined credential", async () => {
    const gate = await gateRead(makeCaller("write", null), "alice", "repo");
    expect(gate?.id).toBe("repo-1");
  });

  test("allows a credential confined to this repository", async () => {
    const gate = await gateRead(
      makeCaller("read", ["repo-1"]),
      "alice",
      "repo",
    );
    expect(gate?.id).toBe("repo-1");
  });

  test("refuses a credential confined to another repository", async () => {
    const gate = await gateRead(
      makeCaller("write", ["other-repo"]),
      "alice",
      "repo",
    );
    expect(gate).toBeNull();
  });
});

describe("callerMayRead", () => {
  const summary = {
    id: "repo-1",
    visibility: "private" as const,
    ownerId: "user-1",
    organizationId: null,
  };

  test("allows an unconfined credential the user may read", async () => {
    expect(await callerMayRead(makeCaller("write", null), summary)).toBe(true);
  });

  test("hides a repository outside the credential's whitelist from listings", async () => {
    // The user may read it, but this token was not issued for it, so it must
    // not appear in an enumeration either
    state.canRead = true;
    expect(
      await callerMayRead(makeCaller("write", ["other-repo"]), summary),
    ).toBe(false);
  });

  test("still defers to the user's own read permission", async () => {
    state.canRead = false;
    expect(await callerMayRead(makeCaller("write", null), summary)).toBe(false);
  });
});

describe("gateWrite", () => {
  test("allows a write credential", async () => {
    const gate = await gateWrite(makeCaller("write", null), "alice", "repo");
    expect(gate?.id).toBe("repo-1");
  });

  test("refuses a read-only credential even when the user may write", async () => {
    state.canWrite = true;
    const gate = await gateWrite(makeCaller("read", null), "alice", "repo");
    expect(gate).toBeNull();
  });

  test("refuses a credential confined to another repository", async () => {
    const gate = await gateWrite(
      makeCaller("write", ["other-repo"]),
      "alice",
      "repo",
    );
    expect(gate).toBeNull();
  });
});

describe("gateWriteByRepositoryId", () => {
  test("allows a write credential", async () => {
    const gate = await gateWriteByRepositoryId(
      makeCaller("write", null),
      "repo-1",
    );
    expect(gate?.id).toBe("repo-1");
  });

  test("refuses a read-only credential", async () => {
    const gate = await gateWriteByRepositoryId(
      makeCaller("read", null),
      "repo-1",
    );
    expect(gate).toBeNull();
  });

  test("refuses a credential confined to another repository", async () => {
    const gate = await gateWriteByRepositoryId(
      makeCaller("write", ["other-repo"]),
      "repo-1",
    );
    expect(gate).toBeNull();
  });
});

describe("gateCreate", () => {
  test("allows an unconfined write credential", () => {
    expect(gateCreate(makeCaller("write", null))).toBe(true);
  });

  test("refuses a read-only credential", () => {
    expect(gateCreate(makeCaller("read", null))).toBe(false);
  });

  test("refuses a credential confined to specific repositories", () => {
    // a token issued for a fixed set of repositories has no business minting
    // new ones: the new repository could never be in its whitelist
    expect(gateCreate(makeCaller("write", ["repo-1"]))).toBe(false);
  });
});

describe("gateRefWrite", () => {
  test("allows an unconfined credential to move any ref", async () => {
    const gate = await gateRefWrite(
      makeCaller("write", null),
      "repo-1",
      "refs/heads/master",
    );
    expect(gate?.id).toBe("repo-1");
  });

  test("allows a credential whose ref patterns match the target ref", async () => {
    const gate = await gateRefWrite(
      makeRefCaller("repo-1", ["refs/heads/agent/*"]),
      "repo-1",
      "refs/heads/agent/task-1",
    );
    expect(gate?.id).toBe("repo-1");
  });

  test("refuses a credential whose ref patterns exclude the target ref", async () => {
    const gate = await gateRefWrite(
      makeRefCaller("repo-1", ["refs/heads/agent/*"]),
      "repo-1",
      "refs/heads/master",
    );
    expect(gate).toBeNull();
  });

  test("refuses a read-only credential before the ref is considered", async () => {
    const gate = await gateRefWrite(
      makeCaller("read", null),
      "repo-1",
      "refs/heads/agent/task-1",
    );
    expect(gate).toBeNull();
  });
});
