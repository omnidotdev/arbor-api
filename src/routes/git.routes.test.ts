import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

/**
 * Route-level authorization tests for the Smart-HTTP git endpoints.
 *
 * These verify the visibility / authentication / authorization gating
 * (no info leak for private repos, 401/403 for writes) without a live
 * IDP or database. The git protocol services and access checks are
 * stubbed at the `lib/git` module boundary.
 */

type RepoSummary = {
  id: string;
  visibility: "public" | "private";
  ownerId: string;
  organizationId: string | null;
} | null;

// Confine a scope to whole repositories (no ref/path limits)
const repos = (
  ids: string[],
): { repositoryId: string; refPatterns: null; pathPatterns: null }[] =>
  ids.map((repositoryId) => ({
    repositoryId,
    refPatterns: null,
    pathPatterns: null,
  }));

// Mutable test state controlling the stubbed boundary
const state: {
  repo: RepoSummary;
  canRead: boolean;
  canWrite: boolean;
  authedUser: { id: string } | null;
  scope: {
    permission: "read" | "write";
    repositories: ReturnType<typeof repos> | null;
    boundOrganizationId?: string;
  };
  // The credential scope each read check was handed
  readScopes: unknown[];
  // Whether the closed-beta gate blocks the caller (stubbed at the lib/git
  // boundary; the gate's own decision logic is unit-tested in betaGate.plugin)
  betaBlocked: boolean;
  // Default-branch HEAD before/after a push, to model whether it advanced
  headBefore: string;
  headAfter: string;
  // A repository that moved away from `from` (owner/repo) to `to`
  redirect: { from: string; to: { owner: string; repo: string } } | null;
  // The owner/repo paths the routes asked the summary and storage for
  paths: string[];
  // On-disk size the storage stub reports for the pushed repository
  repoBytes: number;
} = {
  repo: null,
  canRead: false,
  canWrite: false,
  authedUser: null,
  scope: { permission: "write", repositories: null },
  readScopes: [],
  betaBlocked: false,
  headBefore: "head-sha",
  headAfter: "head-sha",
  redirect: null,
  paths: [],
  repoBytes: 0,
};

// getHead is called twice per receive-pack (before, then after); alternate
let headCall = 0;

// Records auto-triggered dependency discovery and project sync so a push can assert
const discoverCalls: string[] = [];
const reconcileCalls: string[] = [];
// CloudEvents emitted during a request (a successful push emits one)
const emittedEvents: { type: string; data?: unknown }[] = [];

const noopResult = { success: true, data: new Uint8Array([1, 2, 3]) };

// Bun module mocks are process-wide and outlive this file, so every stub
// carries the real module's other exports: a later file importing any of
// them still links. Loaded cache-busted so it is the real module even when
// another file mocked the specifier first
const realGit: typeof import("lib/git") = {
  ...(await import(`../lib/git/index.ts?real=${"git.routes"}`)),
};
const realEntitlements: typeof import("lib/entitlements") = {
  ...(await import(`../lib/entitlements/index.ts?real=${"git.routes"}`)),
};
const realProviders: typeof import("lib/providers") = {
  ...(await import(`../lib/providers/index.ts?real=${"git.routes"}`)),
};
const realDependencies: typeof import("lib/dependencies") = {
  ...(await import(`../lib/dependencies/index.ts?real=${"git.routes"}`)),
};

mock.module("lib/git", () => ({
  ...realGit,
  repositoryService: {
    exists: async () => state.repo !== null,
  },
  gitService: {
    listBranches: async () => [{ name: "master" }],
    getLog: async () => [],
    getTree: async () => [],
    getFileContent: async () => "content",
    getFileRaw: async () => Buffer.from("content"),
    getHead: async () =>
      headCall++ % 2 === 0 ? state.headBefore : state.headAfter,
  },
  advertiseRefs: async (owner: string, repo: string) => {
    state.paths.push(`${owner}/${repo}`);
    return noopResult;
  },
  uploadPack: async () => noopResult,
  receivePack: async () => noopResult,
  getServiceContentType: () => "application/x-git-upload-pack-advertisement",
  getServiceResultContentType: () => "application/x-git-upload-pack-result",
  parseGitService: (s?: string) =>
    s === "git-upload-pack" || s === "git-receive-pack" ? s : null,
  // git access boundary
  resolveRepositorySummary: async (owner: string, repo: string) => {
    state.paths.push(`${owner}/${repo}`);
    return (
      state.repo && {
        ...state.repo,
        slug: repo,
        storageKey: null,
        owner: { username: owner },
      }
    );
  },
  resolveRepositoryRedirect: async (owner: string, repo: string) =>
    state.redirect && state.redirect.from === `${owner}/${repo}`
      ? state.redirect.to
      : null,
  authenticateGitRequest: async () =>
    state.authedUser ? { user: state.authedUser, scope: state.scope } : null,
  canReadRepository: async (
    _user: unknown,
    _repo: unknown,
    _db: unknown,
    scope: unknown,
  ) => {
    state.readScopes.push(scope);
    return state.canRead;
  },
  canWriteRepository: async () => state.canWrite,
  isGitCallerBetaBlocked: async () => state.betaBlocked,
}));

// NB: mock.module registrations are global and the first registration for a
// module wins for the whole suite run, so this stub must expose every
// storage.config export any module links against (e.g. repository.service),
// not only the two this file uses
mock.module("lib/git/storage.config", () => ({
  gitStorageConfig: {
    repositoriesPath: "/var/lib/arbor/repos",
    maxRepoSize: 1024 * 1024 * 1024,
    maxPushSize: 256 * 1024 * 1024,
    maxUploadRequestSize: 16 * 1024 * 1024,
    defaultBranch: "master",
  },
  getRepositoryPath: (owner: string, repo: string) =>
    `/var/lib/arbor/repos/${owner}/${repo}.git`,
  ensureReposDirectory: async () => {},
  ensureOwnerDirectory: async () => {},
  getRepositorySize: async () => state.repoBytes,
  getOrganizationStorageBytes: async () => 0,
  invalidateRepositorySizeCache: () => {},
}));

// mock.module registrations are global for the whole suite run, so this stub
// must expose every runtime export of lib/dependencies that any module links
// against (mcp/server and the graphql plugins import repositoryBlastRadius and
// the pure helpers), not only the one this file exercises
mock.module("lib/dependencies", () => ({
  discoverDependencies: async (args: { input: { repositoryId: string } }) => {
    discoverCalls.push(args.input.repositoryId);
    return { internalDependencies: 0, externalDependencies: 0, error: null };
  },
  reconcileProjectMembership: async (args: {
    input: { repositoryId: string };
  }) => {
    reconcileCalls.push(args.input.repositoryId);
    return { linkedProjects: 0, error: null };
  },
  repositoryBlastRadius: async () => [],
  computeBlastRadius: () => [],
  parseNpmManifest: () => ({ packageManager: "npm", dependencies: [] }),
  parseCargoManifest: () => ({ packageManager: "cargo", dependencies: [] }),
  parseGoManifest: () => ({ packageManager: "go", dependencies: [] }),
  parsePipManifest: () => ({ packageManager: "pip", dependencies: [] }),
  partitionDependencies: () => ({ internal: [], external: [] }),
  parseProjectDescriptor: () => [],
  resolveDescriptorProjectIds: () => [],
}));

mock.module("lib/entitlements", () => ({
  ...realEntitlements,
  isWithinLimit: async () => true,
}));

// Capture emitted CloudEvents (a push emits arbor.repository.pushed). billing is
// exported by lib/providers too, so the whole-module stub must expose it
mock.module("lib/providers", () => ({
  ...realProviders,
  default: {
    emit: async (event: { type: string; data?: unknown }) => {
      emittedEvents.push(event);
    },
  },
  billing: {},
}));

// Bun module mocks are process-wide and outlive this file, so put the real
// exports back for the files that run after it. They are copied before any
// mock, since a mock also rewrites an already loaded module's live exports
afterAll(() => {
  mock.module("lib/git", () => realGit);
  mock.module("lib/dependencies", () => realDependencies);
  mock.module("lib/entitlements", () => realEntitlements);
  mock.module("lib/providers", () => realProviders);
});

mock.module("lib/db/db", () => ({
  dbPool: {
    query: {
      // the push handler loads the repo's branch protection rules; none by default
      branchProtectionRuleTable: { findMany: async () => [] },
    },
  },
}));

mock.module("lib/graphql/plugins/authorization/constants", () => ({
  FEATURE_KEYS: { MAX_STORAGE_BYTES: "max_storage_bytes" },
  billingBypassOrgIds: [],
}));

// Import AFTER mocks are registered
const { Elysia } = await import("elysia");
const gitRoutes = (await import("./git.routes")).default;

const makeApp = () => new Elysia().use(gitRoutes);

const reset = () => {
  state.repo = null;
  state.canRead = false;
  state.canWrite = false;
  state.authedUser = null;
  state.scope = { permission: "write", repositories: null };
  state.readScopes = [];
  state.betaBlocked = false;
  // Default: HEAD unchanged by a push, so discovery is not auto-triggered
  state.headBefore = "head-sha";
  state.headAfter = "head-sha";
  headCall = 0;
  state.redirect = null;
  state.paths = [];
  state.repoBytes = 0;
  discoverCalls.length = 0;
  reconcileCalls.length = 0;
  emittedEvents.length = 0;
};

beforeEach(reset);

describe("git routes after a repository moved owner", () => {
  test("an old clone path reaches the repository where it lives now", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o2",
      organizationId: "org-b",
    };
    state.canRead = true;
    state.redirect = { from: "alice/repo", to: { owner: "bob", repo: "repo" } };

    const res = await makeApp().handle(
      new Request(
        "http://localhost/git/alice/repo.git/info/refs?service=git-upload-pack",
      ),
    );
    expect(res.status).toBe(200);
    // Access checks and storage both ran against the current path
    expect(state.paths).toEqual(["bob/repo", "bob/repo"]);
  });

  test("a path nothing moved away from is served as asked", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.canRead = true;

    await makeApp().handle(
      new Request(
        "http://localhost/git/alice/repo.git/info/refs?service=git-upload-pack",
      ),
    );
    expect(state.paths).toEqual(["alice/repo", "alice/repo"]);
  });
});

describe("git routes read authorization", () => {
  test("public repo read is allowed anonymously => 200", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.canRead = true;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/branches"),
    );
    expect(res.status).toBe(200);
  });

  test("private repo JSON read is 404 for anonymous, with no Basic challenge", async () => {
    state.repo = {
      id: "r1",
      visibility: "private",
      ownerId: "o1",
      organizationId: null,
    };
    state.canRead = false;
    state.authedUser = null;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/branches"),
    );
    // Browser JSON endpoints must NOT send WWW-Authenticate: Basic, or the
    // browser pops its native auth dialog on any 401. 404, no challenge; the app
    // authenticates these with a Bearer token. The Basic challenge is reserved
    // for the smart-HTTP transport (info/refs), asserted separately below.
    expect(res.status).toBe(404);
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
  });

  test("private repo read is 200 for the owner", async () => {
    state.repo = {
      id: "r1",
      visibility: "private",
      ownerId: "o1",
      organizationId: null,
    };
    state.authedUser = { id: "o1" };
    state.canRead = true;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/branches", {
        headers: { authorization: "Bearer tok" },
      }),
    );
    expect(res.status).toBe(200);
  });

  test("private repo read is 404 for authenticated non-member (no info leak)", async () => {
    state.repo = {
      id: "r1",
      visibility: "private",
      ownerId: "o1",
      organizationId: null,
    };
    state.authedUser = { id: "stranger" };
    state.canRead = false;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/branches", {
        headers: { authorization: "Bearer tok" },
      }),
    );
    expect(res.status).toBe(404);
  });

  test("closed-beta gate: a non-whitelisted owner read is 404 (no info leak)", async () => {
    state.repo = {
      id: "r1",
      visibility: "private",
      ownerId: "o1",
      organizationId: null,
    };
    // the owner could otherwise read, but the beta gate blocks them
    state.authedUser = { id: "o1" };
    state.canRead = true;
    state.betaBlocked = true;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/branches", {
        headers: { authorization: "Bearer tok" },
      }),
    );
    expect(res.status).toBe(404);
  });

  test("closed-beta gate: an anonymous JSON read is 404 with no Basic challenge", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.canRead = true;
    state.betaBlocked = true;
    state.authedUser = null;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/branches"),
    );
    // browser JSON endpoint: 404, never a Basic challenge (see the smart-HTTP
    // info/refs test below for the CLI's 401 challenge)
    expect(res.status).toBe(404);
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
  });

  test("closed-beta gate: an authenticated non-whitelisted read is 404 (no info leak)", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.canRead = true;
    state.betaBlocked = true;
    state.authedUser = { id: "stranger" };

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/branches", {
        headers: { authorization: "Bearer tok" },
      }),
    );
    // credentials presented but still gated => 404, leaking nothing
    expect(res.status).toBe(404);
  });

  test("private repo upload-pack info/refs is 401 for anonymous", async () => {
    state.repo = {
      id: "r1",
      visibility: "private",
      ownerId: "o1",
      organizationId: null,
    };
    state.canRead = false;

    const res = await makeApp().handle(
      new Request(
        "http://localhost/git/alice/repo/info/refs?service=git-upload-pack",
      ),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe('Basic realm="Arbor"');
  });
});

describe("git routes write authorization", () => {
  test("receive-pack info/refs anonymous => 401 with WWW-Authenticate", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.authedUser = null;
    state.canWrite = false;

    const res = await makeApp().handle(
      new Request(
        "http://localhost/git/alice/repo/info/refs?service=git-receive-pack",
      ),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe('Basic realm="Arbor"');
  });

  test("git-receive-pack anonymous => 401 with WWW-Authenticate", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.authedUser = null;
    state.canWrite = false;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array([0]),
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe('Basic realm="Arbor"');
  });

  test("git-receive-pack authenticated non-writer => 403", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.authedUser = { id: "reader" };
    state.canWrite = false;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array([0]),
        headers: { authorization: "Bearer tok" },
      }),
    );
    expect(res.status).toBe(403);
  });

  test("git-receive-pack owner/writer => proceeds (200)", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.authedUser = { id: "o1" };
    state.canWrite = true;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array([0]),
        headers: { authorization: "Bearer tok" },
      }),
    );
    expect(res.status).toBe(200);
  });

  test("a personal repository at the size limit refuses the push (403)", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.authedUser = { id: "o1" };
    state.canWrite = true;
    state.repoBytes = 1024 * 1024 * 1024;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array([0]),
        headers: { authorization: "Bearer tok" },
      }),
    );
    expect(res.status).toBe(403);
  });

  test("a push declaring more than the room left is refused before reading (413)", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.authedUser = { id: "o1" };
    state.canWrite = true;
    // 10 bytes of room left under the repository size limit
    state.repoBytes = 1024 * 1024 * 1024 - 10;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array(11),
        headers: { authorization: "Bearer tok", "content-length": "11" },
      }),
    );
    expect(res.status).toBe(413);
  });

  test("closed-beta gate: a non-whitelisted writer push is 404 (no info leak)", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    // the owner could otherwise push, but the beta gate blocks them, and the
    // response is the 404 no-info-leak shape rather than a 403
    state.authedUser = { id: "o1" };
    state.canWrite = true;
    state.betaBlocked = true;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array([0]),
        headers: { authorization: "Bearer tok" },
      }),
    );
    expect(res.status).toBe(404);
  });

  test("git-receive-pack emits arbor.repository.pushed on a successful push", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.authedUser = { id: "o1" };
    state.canWrite = true;
    // model the default branch advancing
    state.headBefore = "old-sha";
    state.headAfter = "new-sha";

    await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array([0]),
        headers: { authorization: "Bearer tok" },
      }),
    );

    const pushed = emittedEvents.find(
      (event) => event.type === "arbor.repository.pushed",
    );
    expect(pushed).toBeDefined();
    expect(pushed?.data).toMatchObject({
      repositoryId: "r1",
      owner: "alice",
      name: "repo",
      tip: "new-sha",
      advancedDefaultBranch: true,
    });
  });

  test("a push that advances the default branch auto-scans dependencies", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.authedUser = { id: "o1" };
    state.canWrite = true;
    // HEAD moved, so the default branch advanced
    state.headBefore = "old-sha";
    state.headAfter = "new-sha";

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array([0]),
        headers: { authorization: "Bearer tok" },
      }),
    );

    expect(res.status).toBe(200);
    expect(discoverCalls).toEqual(["r1"]);
    expect(reconcileCalls).toEqual(["r1"]);
  });

  test("a push that does not move the default branch does not scan", async () => {
    state.repo = {
      id: "r1",
      visibility: "public",
      ownerId: "o1",
      organizationId: null,
    };
    state.authedUser = { id: "o1" };
    state.canWrite = true;
    // HEAD unchanged (e.g. a push to a feature branch)
    state.headBefore = "same-sha";
    state.headAfter = "same-sha";

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array([0]),
        headers: { authorization: "Bearer tok" },
      }),
    );

    expect(res.status).toBe(200);
    expect(discoverCalls).toEqual([]);
    expect(reconcileCalls).toEqual([]);
  });

  test("private repo receive-pack anonymous => 401 (write check precedes read masking)", async () => {
    state.repo = {
      id: "r1",
      visibility: "private",
      ownerId: "o1",
      organizationId: null,
    };
    state.authedUser = null;
    state.canWrite = false;

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array([0]),
      }),
    );
    expect(res.status).toBe(401);
  });
});

describe("git routes token scope enforcement", () => {
  const repo = {
    id: "r1",
    visibility: "private" as const,
    ownerId: "o1",
    organizationId: null,
  };

  test("a token confined to another repository cannot read this one => 404", async () => {
    state.repo = repo;
    state.canRead = true;
    state.authedUser = { id: "o1" };
    // owner-level access, but the credential is confined elsewhere
    state.scope = { permission: "write", repositories: repos(["other-repo"]) };

    const res = await makeApp().handle(
      new Request(
        "http://localhost/git/alice/repo/info/refs?service=git-upload-pack",
        { headers: { authorization: "Bearer arbor_pat_x" } },
      ),
    );

    // same 404 as a nonexistent repo, so a confined token learns nothing
    expect(res.status).toBe(404);
  });

  test("a token confined to this repository can read it => 200", async () => {
    state.repo = repo;
    state.canRead = true;
    state.authedUser = { id: "o1" };
    state.scope = { permission: "read", repositories: repos(["r1"]) };

    const res = await makeApp().handle(
      new Request(
        "http://localhost/git/alice/repo/info/refs?service=git-upload-pack",
        { headers: { authorization: "Bearer arbor_pat_x" } },
      ),
    );

    expect(res.status).toBe(200);
  });

  test("a read-only token cannot push => 403", async () => {
    state.repo = repo;
    state.canWrite = true;
    state.authedUser = { id: "o1" };
    state.scope = { permission: "read", repositories: null };

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array([0]),
        headers: { authorization: "Bearer arbor_pat_x" },
      }),
    );

    expect(res.status).toBe(403);
  });

  test("a read-only token can still fetch => 200", async () => {
    state.repo = repo;
    state.canRead = true;
    state.authedUser = { id: "o1" };
    state.scope = { permission: "read", repositories: null };

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-upload-pack", {
        method: "POST",
        body: new Uint8Array([0]),
        headers: { authorization: "Bearer arbor_pat_x" },
      }),
    );

    expect(res.status).toBe(200);
  });

  test("a token confined elsewhere cannot push here => 403", async () => {
    state.repo = repo;
    state.canWrite = true;
    state.authedUser = { id: "o1" };
    state.scope = { permission: "write", repositories: repos(["other-repo"]) };

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array([0]),
        headers: { authorization: "Bearer arbor_pat_x" },
      }),
    );

    expect(res.status).toBe(403);
  });

  test("the receive-pack advertisement is refused for a read-only token => 403", async () => {
    state.repo = repo;
    state.canWrite = true;
    state.authedUser = { id: "o1" };
    state.scope = { permission: "read", repositories: null };

    const res = await makeApp().handle(
      new Request(
        "http://localhost/git/alice/repo/info/refs?service=git-receive-pack",
        { headers: { authorization: "Bearer arbor_pat_x" } },
      ),
    );

    expect(res.status).toBe(403);
  });

  test("the read check sees the credential's scope, so a bound token can read", async () => {
    state.repo = { ...repo, organizationId: "org-row-1" };
    state.canRead = true;
    state.authedUser = { id: "fractal-builds" };
    state.scope = {
      permission: "read",
      repositories: repos(["r1"]),
      boundOrganizationId: "org-row-1",
    };

    const res = await makeApp().handle(
      new Request(
        "http://localhost/git/alice/repo.git/info/refs?service=git-upload-pack",
        {
          headers: {
            authorization: `Basic ${Buffer.from("x-access-token:arbor_pat_minted").toString("base64")}`,
          },
        },
      ),
    );

    expect(res.status).toBe(200);
    expect(state.readScopes).toEqual([state.scope]);
  });

  test("a bound read token cannot push => 403", async () => {
    state.repo = { ...repo, organizationId: "org-row-1" };
    state.canWrite = true;
    state.authedUser = { id: "fractal-builds" };
    state.scope = {
      permission: "read",
      repositories: repos(["r1"]),
      boundOrganizationId: "org-row-1",
    };

    const res = await makeApp().handle(
      new Request("http://localhost/git/alice/repo/git-receive-pack", {
        method: "POST",
        body: new Uint8Array([0]),
        headers: { authorization: "Bearer arbor_pat_minted" },
      }),
    );

    expect(res.status).toBe(403);
  });
});
