import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

/**
 * The MCP tools a product uses to work on a branch without a clone:
 * `commit_files`, `close_pull_request`, `get_change`, and `create_change`
 * linked to a pull request, and how far a granted product reaches with them.
 *
 * Driven through a real MCP client over an in-memory transport. The real
 * gates and token-scope checks run; the repository lookup, write access, the
 * git write itself (covered by lib/git/commitFiles.test.ts), storage sizes and
 * the database are stubbed at their module boundaries
 */

const REPO_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_REPO_ID = "22222222-2222-4222-8222-222222222222";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const COMMITTED = "c".repeat(40);

type CommitCall = {
  owner: string;
  repo: string;
  input: import("lib/git/commitFiles").CommitFilesInput;
};

const state = {
  repo: {
    id: REPO_ID,
    visibility: "private" as const,
    ownerId: "owner-1",
    organizationId: null as string | null,
  },
  canWrite: true,
  canRead: true,
  repoBytes: 0,
  commitStatus: "committed" as
    | "committed"
    | "ref-moved"
    | "ref-exists"
    | "unchanged",
  commitCalls: [] as CommitCall[],
  emitted: [] as { type: string; data?: Record<string, unknown> }[],
  pullRequest: null as {
    id: string;
    repositoryId: string;
    state?: string;
    sourceBranch?: string;
    targetBranch?: string;
    authorId?: string;
  } | null,
  closed: null as Record<string, unknown> | null,
  stack: null as {
    id: string;
    repositoryId: string;
    authorId?: string;
    baseBranch?: string;
  } | null,
  grant: null as { id: string; refPatterns: string[] } | null,
  sizeInvalidations: 0,
  branches: ["master", "halcyon/site/abcd1234", "feature/x"],
  change: null as Record<string, unknown> | null,
  checks: [] as { name: string; status: string; required: boolean }[],
  inserted: [] as Record<string, unknown>[],
};

// Bun module mocks are process-wide and outlive this file, so each stub
// carries the real module's other exports. Loaded cache-busted so they are
// the real modules even when another file mocked the specifier first
const realGit: typeof import("lib/git") = {
  ...(await import(`../git/index.ts?real=${"mcpCommitFiles"}`)),
};
const realCommitFiles: typeof import("lib/git/commitFiles") = await import(
  `../git/commitFiles.ts?real=${"mcpCommitFiles"}`
);
const realProviders: typeof import("lib/providers") = await import(
  `../providers/index.ts?real=${"mcpCommitFiles"}`
);
const realPullRequest: typeof import("lib/pullRequest") = await import(
  `../pullRequest/index.ts?real=${"mcpCommitFiles"}`
);

mock.module("lib/git", () => ({
  ...realGit,
  resolveRepositorySummary: async (owner: string, repo: string) =>
    state.repo && {
      ...state.repo,
      slug: repo,
      storageKey: null,
      owner: { username: owner },
    },
  canReadRepository: async () => state.canRead,
  canWriteRepository: async () => state.canWrite,
  repositoryService: {},
  gitService: {
    getHead: async () => BASE,
    listBranches: async () => state.branches.map((name) => ({ name })),
  },
}));

// Bun module mocks are process-wide and outlive this file, so put the real
// exports back for the files that run after it. They are copied before any
// mock, since a mock also rewrites an already loaded module's live exports
afterAll(() => {
  mock.module("lib/git", () => realGit);
});

mock.module("lib/git/commitFiles", () => ({
  ...realCommitFiles,
  commitFiles: async (
    owner: string,
    repo: string,
    input: CommitCall["input"],
  ) => {
    // The real request validation still runs
    const problem = realCommitFiles.commitFilesProblem(input);
    if (problem) throw new realCommitFiles.CommitFilesError(problem);
    state.commitCalls.push({ owner, repo, input });
    return {
      commitOid: state.commitStatus === "committed" ? COMMITTED : null,
      status: state.commitStatus,
    };
  },
}));

mock.module("lib/git/storage.config", () => ({
  gitStorageConfig: {
    repositoriesPath: "/nonexistent",
    maxRepoSize: 64 * 1024 * 1024,
    maxPushSize: 32 * 1024 * 1024,
    defaultBranch: "master",
  },
  getRepositoryPath: (owner: string, repo: string) =>
    `/nonexistent/${owner}/${repo}.git`,
  ensureReposDirectory: async () => {},
  ensureOwnerDirectory: async () => {},
  getRepositorySize: async () => state.repoBytes,
  getOrganizationStorageBytes: async () => 0,
  invalidateRepositorySizeCache: () => {
    state.sizeInvalidations++;
  },
}));

mock.module("lib/providers", () => ({
  ...realProviders,
  default: {
    emit: async (event: { type: string; data?: Record<string, unknown> }) => {
      state.emitted.push(event);
    },
  },
  billing: {},
}));

mock.module("lib/pullRequest", () => ({
  ...realPullRequest,
  pullRequestService: {
    ...realPullRequest.pullRequestService,
    createPullRequest: async () => ({ id: "pr-new", number: 9 }),
    setPullRequestState: async (id: string, action: string) => {
      if (action !== "close") return null;
      return state.closed ? { id, ...state.closed } : null;
    },
  },
}));

mock.module("lib/db/db", () => ({
  dbPool: {
    query: {
      repositoryTable: { findFirst: async () => state.repo },
      pullRequestTable: { findFirst: async () => state.pullRequest },
      stackTable: { findFirst: async () => state.stack },
      changeTable: { findFirst: async () => state.change },
      verificationCheckTable: { findMany: async () => state.checks },
      productRepositoryGrantTable: { findFirst: async () => state.grant },
    },
    execute: async () => undefined,
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        state.inserted.push(values);
        return { returning: async () => [{ id: "change-new" }] };
      },
    }),
  },
}));

const { createArborMcpServer } = await import("./server");

import type { TokenScope } from "lib/auth/tokenScope";
import type { McpCaller } from "./auth";

/** A product job token: one repository, its own branches, the site folder */
const JOB_SCOPE: TokenScope = {
  permission: "write",
  repositories: [
    {
      repositoryId: REPO_ID,
      refPatterns: ["refs/heads/halcyon/**"],
      pathPatterns: ["site/**"],
    },
  ],
};

const callerWith = (
  scope: TokenScope,
  agent: { slug: string } | null = null,
): McpCaller =>
  ({
    user: {
      id: "halcyon-user",
      username: "halcyon",
      name: "Halcyon",
      email: "halcyon-forge@example.test",
    },
    agent,
    scope,
    organizations: [],
    claimsSource: "identity",
  }) as unknown as McpCaller;

const connect = async (caller: McpCaller = callerWith(JOB_SCOPE)) => {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  const server = createArborMcpServer(caller);
  await Promise.all([
    client.connect(clientTransport),
    server.server.connect(serverTransport),
  ]);
  return client;
};

type ToolResult = {
  content: { type: string; text?: string }[];
  isError?: boolean;
};

const call = async (
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; json: unknown }> => {
  const result = (await client.callTool({
    name,
    arguments: args,
  })) as ToolResult;
  const text = result.content[0]?.text ?? "";
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { isError: Boolean(result.isError), text, json };
};

const commitArgs = (overrides: Record<string, unknown> = {}) => ({
  owner: "acme",
  repo: "site",
  branch: "halcyon/site/abcd1234",
  baseSha: BASE,
  message: "Fix the heading",
  files: [{ path: "site/index.html", content: "<h1>hi</h1>" }],
  ...overrides,
});

beforeEach(() => {
  state.repo = {
    id: REPO_ID,
    visibility: "private",
    ownerId: "owner-1",
    organizationId: null,
  };
  state.canWrite = true;
  state.canRead = true;
  state.repoBytes = 0;
  state.commitStatus = "committed";
  state.commitCalls = [];
  state.emitted = [];
  state.pullRequest = null;
  state.closed = null;
  state.stack = null;
  state.grant = null;
  state.sizeInvalidations = 0;
  state.change = null;
  state.checks = [];
  state.inserted = [];
});

describe("commit_files", () => {
  test("commits within the token's branches and paths, as the token's user, and reports a push", async () => {
    const client = await connect(callerWith(JOB_SCOPE, { slug: "fixer" }));

    const result = await call(
      client,
      "commit_files",
      commitArgs({
        files: [
          { path: "site/index.html", content: "<h1>hi</h1>" },
          {
            path: "site/logo.svg",
            content: Buffer.from("<svg/>").toString("base64"),
            encoding: "base64",
          },
          { path: "site/old.css", delete: true },
        ],
      }),
    );

    expect(result.isError).toBe(false);
    expect(result.json).toEqual({
      sha: COMMITTED,
      branch: "halcyon/site/abcd1234",
    });

    const [commit] = state.commitCalls;
    expect(commit?.input.parentOid).toBe(BASE);
    expect(commit?.input.expectedRefOid).toBeNull();
    expect(commit?.input.author).toEqual({
      name: "Halcyon",
      email: "halcyon-forge@example.test",
    });
    expect(commit?.input.message).toBe("Fix the heading\n\nArbor-Agent: fixer");
    expect(commit?.input.files).toEqual([
      { path: "site/index.html", content: Buffer.from("<h1>hi</h1>") },
      { path: "site/logo.svg", content: Buffer.from("<svg/>") },
      { path: "site/old.css", delete: true },
    ]);

    expect(state.emitted.map((event) => event.type)).toEqual([
      "arbor.repository.pushed",
    ]);
    expect(state.emitted[0]?.data).toMatchObject({
      repositoryId: REPO_ID,
      owner: "acme",
      name: "site",
      pushedBy: "halcyon-user",
      advancedDefaultBranch: false,
    });
  });

  test("refuses a branch outside the token's refs", async () => {
    const client = await connect();

    for (const branch of ["master", "feature/x", "halcyonx/y"]) {
      const result = await call(client, "commit_files", commitArgs({ branch }));
      expect(result.isError).toBe(true);
      expect(result.text).toContain("may not write that branch");
    }
    expect(state.commitCalls).toHaveLength(0);
    expect(state.emitted).toHaveLength(0);
  });

  test("refuses a path outside the token's paths, before writing anything", async () => {
    const client = await connect();

    const result = await call(
      client,
      "commit_files",
      commitArgs({
        files: [
          { path: "site/index.html", content: "ok" },
          { path: ".ci/deploy.yml", content: "steal: secrets" },
        ],
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.text).toContain("may not write .ci/deploy.yml");
    expect(state.commitCalls).toHaveLength(0);
  });

  test("refuses a read token, and a caller without write access", async () => {
    const readOnly = await connect(
      callerWith({ ...JOB_SCOPE, permission: "read" }),
    );
    expect((await call(readOnly, "commit_files", commitArgs())).isError).toBe(
      true,
    );

    state.canWrite = false;
    const noWrite = await connect();
    expect((await call(noWrite, "commit_files", commitArgs())).isError).toBe(
      true,
    );
    expect(state.commitCalls).toHaveLength(0);
  });

  test("a token for another repository cannot write this one", async () => {
    const client = await connect(
      callerWith({
        permission: "write",
        repositories: [
          {
            repositoryId: OTHER_REPO_ID,
            refPatterns: ["refs/heads/halcyon/**"],
            pathPatterns: null,
          },
        ],
      }),
    );
    expect((await call(client, "commit_files", commitArgs())).isError).toBe(
      true,
    );
    expect(state.commitCalls).toHaveLength(0);
  });

  test("updates only through a compare-and-swap on the branch head", async () => {
    const client = await connect();

    const update = await call(
      client,
      "commit_files",
      commitArgs({ baseSha: undefined, expectedHeadSha: HEAD }),
    );
    expect(update.isError).toBe(false);
    expect(state.commitCalls[0]?.input).toMatchObject({
      parentOid: HEAD,
      expectedRefOid: HEAD,
    });

    state.commitStatus = "ref-moved";
    const moved = await call(
      client,
      "commit_files",
      commitArgs({ baseSha: undefined, expectedHeadSha: HEAD }),
    );
    expect(moved.isError).toBe(true);
    expect(moved.text).toContain("has moved");

    state.commitStatus = "ref-exists";
    const exists = await call(client, "commit_files", commitArgs());
    expect(exists.isError).toBe(true);
    expect(exists.text).toContain("already exists");

    // Only the committed write reported a push, but every attempt drops the
    // cached repository size, since a refused one may still have written
    expect(state.emitted).toHaveLength(1);
    expect(state.sizeInvalidations).toBe(3);
  });

  test("needs exactly one of baseSha or expectedHeadSha", async () => {
    const client = await connect();

    for (const args of [
      commitArgs({ baseSha: undefined }),
      commitArgs({ expectedHeadSha: HEAD }),
    ]) {
      const result = await call(client, "commit_files", args);
      expect(result.isError).toBe(true);
      expect(result.text).toContain("exactly one");
    }
  });

  test("an unchanged tree writes nothing and reports no push", async () => {
    state.commitStatus = "unchanged";
    const client = await connect();

    const result = await call(client, "commit_files", commitArgs());
    expect(result.json).toEqual({
      sha: null,
      branch: "halcyon/site/abcd1234",
      unchanged: true,
    });
    expect(state.emitted).toHaveLength(0);
  });

  test("caps file count, file size, and the repository's storage", async () => {
    const client = await connect();

    const tooMany = await call(
      client,
      "commit_files",
      commitArgs({
        files: Array.from({ length: 101 }, (_, i) => ({
          path: `site/f${i}.txt`,
          content: "x",
        })),
      }),
    );
    expect(tooMany.isError).toBe(true);

    const tooBig = await call(
      client,
      "commit_files",
      commitArgs({
        files: [
          {
            path: "site/big.bin",
            content: Buffer.alloc(
              realCommitFiles.MAX_COMMIT_FILE_BYTES + 1,
            ).toString("base64"),
            encoding: "base64",
          },
        ],
      }),
    );
    expect(tooBig.isError).toBe(true);
    expect(tooBig.text).toContain("larger than");

    // The repository is near its size limit (64 MiB in this stub)
    state.repoBytes = 64 * 1024 * 1024 - 10;
    const full = await call(
      client,
      "commit_files",
      commitArgs({
        files: [{ path: "site/a.txt", content: "more than ten bytes" }],
      }),
    );
    expect(full.isError).toBe(true);
    expect(full.text).toContain("size limit");

    expect(state.commitCalls).toHaveLength(0);
  });

  test("commits a full-size lockfile sent as base64", async () => {
    const client = await connect();
    const lockfile = Buffer.alloc(realCommitFiles.MAX_COMMIT_FILE_BYTES, "a");

    const result = await call(
      client,
      "commit_files",
      commitArgs({
        files: [
          {
            path: "site/package-lock.json",
            content: lockfile.toString("base64"),
            encoding: "base64",
          },
        ],
      }),
    );

    expect(result.isError).toBe(false);
    expect(state.commitCalls[0]?.input.files).toEqual([
      { path: "site/package-lock.json", content: lockfile },
    ]);
  });

  test("refuses a file with both content and delete, or neither", async () => {
    const client = await connect();

    for (const file of [
      { path: "site/a.txt", content: "x", delete: true },
      { path: "site/a.txt" },
    ]) {
      expect(
        (await call(client, "commit_files", commitArgs({ files: [file] })))
          .isError,
      ).toBe(true);
    }
    expect(state.commitCalls).toHaveLength(0);
  });
});

describe("close_pull_request", () => {
  test("closes an open pull request and emits the close", async () => {
    state.pullRequest = { id: "pr-1", repositoryId: REPO_ID };
    state.closed = { number: 7, repositoryId: REPO_ID, state: "closed" };
    const client = await connect();

    const result = await call(client, "close_pull_request", {
      owner: "acme",
      repo: "site",
      number: 7,
    });

    expect(result.json).toEqual({ id: "pr-1", number: 7, state: "closed" });
    expect(state.emitted).toEqual([
      expect.objectContaining({
        type: "arbor.pull_request.closed",
        data: expect.objectContaining({ pullRequestId: "pr-1", number: 7 }),
      }),
    ]);
  });

  test("refuses a missing or already-final pull request, and a read token", async () => {
    const client = await connect();
    expect(
      (
        await call(client, "close_pull_request", {
          owner: "acme",
          repo: "site",
          number: 7,
        })
      ).text,
    ).toContain("not found");

    state.pullRequest = { id: "pr-1", repositoryId: REPO_ID };
    expect(
      (
        await call(client, "close_pull_request", {
          owner: "acme",
          repo: "site",
          number: 7,
        })
      ).text,
    ).toContain("cannot be closed");

    const readOnly = await connect(
      callerWith({ ...JOB_SCOPE, permission: "read" }),
    );
    expect(
      (
        await call(readOnly, "close_pull_request", {
          owner: "acme",
          repo: "site",
          number: 7,
        })
      ).isError,
    ).toBe(true);
    expect(state.emitted).toHaveLength(0);
  });
});

describe("get_change", () => {
  const CHANGE_ID = "33333333-3333-4333-8333-333333333333";

  test("returns the change with its checks and the required-check verdict", async () => {
    state.change = {
      id: CHANGE_ID,
      title: "Fix",
      repository: state.repo,
    };
    state.checks = [
      { name: "build", status: "passed", required: true },
      { name: "lint", status: "running", required: true },
      { name: "preview", status: "failed", required: false },
    ];
    const client = await connect();

    const result = await call(client, "get_change", { changeId: CHANGE_ID });

    expect(result.json).toEqual({
      id: CHANGE_ID,
      title: "Fix",
      verificationChecks: state.checks,
      requiredChecks: { total: 2, verdict: "pending" },
    });
  });

  test("hides a change the caller cannot read", async () => {
    state.change = { id: CHANGE_ID, title: "Fix", repository: state.repo };
    state.canRead = false;
    const client = await connect();

    expect(
      (await call(client, "get_change", { changeId: CHANGE_ID })).text,
    ).toContain("not found");
  });
});

describe("create_change with a pull request", () => {
  const STACK_ID = "44444444-4444-4444-8444-444444444444";
  const PR_ID = "55555555-5555-4555-8555-555555555555";

  const openPullRequest = {
    id: PR_ID,
    repositoryId: REPO_ID,
    state: "open",
    sourceBranch: "halcyon/site/abcd1234",
    targetBranch: "master",
    authorId: "someone",
  };
  const stack = {
    id: STACK_ID,
    repositoryId: REPO_ID,
    authorId: "someone",
    baseBranch: "master",
  };

  test("links a pull request in the stack's repository", async () => {
    state.stack = stack;
    state.pullRequest = openPullRequest;
    const client = await connect();

    const result = await call(client, "create_change", {
      stackId: STACK_ID,
      title: "Fix",
      headBranch: "halcyon/site/abcd1234",
      pullRequestId: PR_ID,
    });

    expect(result.json).toEqual({ id: "change-new" });
    expect(state.inserted[0]).toMatchObject({ pullRequestId: PR_ID });
  });

  test("refuses a pull request from another repository", async () => {
    state.stack = stack;
    state.pullRequest = { ...openPullRequest, repositoryId: OTHER_REPO_ID };
    const client = await connect();

    const result = await call(client, "create_change", {
      stackId: STACK_ID,
      title: "Fix",
      pullRequestId: PR_ID,
    });

    expect(result.text).toContain("Pull request not found");
    expect(state.inserted).toHaveLength(0);
  });

  test("refuses a pull request that is not open, or not this landing", async () => {
    state.stack = stack;
    const client = await connect();
    const link = (headBranch?: string) =>
      call(client, "create_change", {
        stackId: STACK_ID,
        title: "Fix",
        ...(headBranch ? { headBranch } : {}),
        pullRequestId: PR_ID,
      });

    for (const prState of ["closed", "merged"]) {
      state.pullRequest = { ...openPullRequest, state: prState };
      expect((await link("halcyon/site/abcd1234")).text).toContain("not open");
    }

    state.pullRequest = openPullRequest;
    // another head branch, or none
    for (const headBranch of ["halcyon/site/other", undefined])
      expect((await link(headBranch)).text).toContain("must be from");
    // into another base
    state.pullRequest = { ...openPullRequest, targetBranch: "release" };
    expect((await link("halcyon/site/abcd1234")).text).toContain(
      "must be from",
    );

    expect(state.inserted).toHaveLength(0);
  });
});

describe("a granted product's write tools", () => {
  const HALCYON_SUB = "02ee38fc-a0c9-4804-b931-535e72bee6fb";
  const STACK_ID = "44444444-4444-4444-8444-444444444444";
  const PR_ID = "55555555-5555-4555-8555-555555555555";
  const PRODUCT_ID = "halcyon-user";

  const product = (scope: TokenScope = JOB_SCOPE) =>
    ({
      ...callerWith(scope),
      user: {
        id: PRODUCT_ID,
        identityProviderId: HALCYON_SUB,
        username: "halcyon",
        name: "Halcyon",
        email: "halcyon-forge@example.test",
      },
    }) as unknown as McpCaller;

  const pr = (authorId: string) => ({
    id: PR_ID,
    repositoryId: REPO_ID,
    state: "open",
    sourceBranch: "halcyon/site/abcd1234",
    targetBranch: "master",
    authorId,
  });

  beforeEach(() => {
    state.grant = { id: "grant-1", refPatterns: ["refs/heads/halcyon/**"] };
  });

  test("every write tool but the ones its work needs is off", async () => {
    const client = await connect(product());
    const listed = new Set(
      (await client.listTools()).tools.map((tool) => tool.name),
    );

    for (const name of [
      "create_repository",
      "discover_dependencies",
      "reconcile_project_membership",
      "report_verification_check",
    ]) {
      expect([name, listed.has(name)]).toEqual([name, false]);
      const refused = await client
        .callTool({ name, arguments: {} })
        .then((result) => Boolean(result.isError))
        .catch(() => true);
      expect([name, refused]).toEqual([name, true]);
    }
    for (const name of [
      "commit_files",
      "create_pull_request",
      "close_pull_request",
      "comment_on_pull_request",
      "create_stack",
      "create_change",
      "merge_change",
      "read_file",
      "get_change",
    ])
      expect([name, listed.has(name)]).toEqual([name, true]);

    // a person keeps them all
    const person = await connect();
    const personTools = new Set(
      (await person.listTools()).tools.map((tool) => tool.name),
    );
    expect(personTools.has("discover_dependencies")).toBe(true);
    expect(personTools.has("reconcile_project_membership")).toBe(true);
  });

  test("opens a pull request only from its own branches", async () => {
    const client = await connect(product());
    const open = (sourceBranch: string) =>
      call(client, "create_pull_request", {
        owner: "acme",
        repo: "site",
        title: "Fix",
        sourceBranch,
        targetBranch: "master",
      });

    expect((await open("feature/x")).text).toContain("its own branches");
    expect((await open("halcyon/site/abcd1234")).json).toEqual({
      id: "pr-new",
      number: 9,
    });

    // revoked grant: not even its own branches
    state.grant = null;
    expect((await open("halcyon/site/abcd1234")).text).toContain(
      "its own branches",
    );
  });

  test("closes and comments only on pull requests it authored", async () => {
    state.closed = { number: 7, repositoryId: REPO_ID, state: "closed" };
    const client = await connect(product());
    const target = { owner: "acme", repo: "site", number: 7 };

    state.pullRequest = pr("a-person");
    expect((await call(client, "close_pull_request", target)).text).toContain(
      "its own pull requests",
    );
    expect(
      (
        await call(client, "comment_on_pull_request", {
          ...target,
          body: "hi",
        })
      ).text,
    ).toContain("its own pull requests");
    expect(state.emitted).toHaveLength(0);
    expect(state.inserted).toHaveLength(0);

    state.pullRequest = pr(PRODUCT_ID);
    expect((await call(client, "close_pull_request", target)).isError).toBe(
      false,
    );
  });

  test("adds changes only to its own stacks, from its own branches, linking its own pull requests", async () => {
    const client = await connect(product());
    const add = (args: Record<string, unknown>) =>
      call(client, "create_change", {
        stackId: STACK_ID,
        title: "Fix",
        ...args,
      });
    const ownStack = {
      id: STACK_ID,
      repositoryId: REPO_ID,
      authorId: PRODUCT_ID,
      baseBranch: "master",
    };

    state.stack = { ...ownStack, authorId: "a-person" };
    expect((await add({ headBranch: "halcyon/site/abcd1234" })).text).toContain(
      "its own pull requests and stacks",
    );

    state.stack = ownStack;
    expect((await add({ headBranch: "feature/x" })).text).toContain(
      "its own branches",
    );

    state.pullRequest = pr("a-person");
    expect(
      (
        await add({
          headBranch: "halcyon/site/abcd1234",
          pullRequestId: PR_ID,
        })
      ).text,
    ).toContain("its own pull requests");
    expect(state.inserted).toHaveLength(0);

    state.pullRequest = pr(PRODUCT_ID);
    expect(
      (
        await add({
          headBranch: "halcyon/site/abcd1234",
          pullRequestId: PR_ID,
        })
      ).json,
    ).toEqual({ id: "change-new" });
  });
});
