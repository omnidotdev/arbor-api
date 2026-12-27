import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

/**
 * A granted product's `merge_change` always takes the checks-gated path
 * (lib/productGrant/grantedLanding.ts, tested against Postgres there), and a
 * product never reports its own checks. Driven through a real MCP client; the
 * landing decision, the merge and the database are stubbed at their modules
 */

const HALCYON_SUB = "02ee38fc-a0c9-4804-b931-535e72bee6fb";
const REPO_ID = "11111111-1111-4111-8111-111111111111";
const CHANGE_ID = "33333333-3333-4333-8333-333333333333";
const HEAD = "c".repeat(40);

const state = {
  canWrite: true,
  refusal: null as string | null,
  landingCalls: [] as Record<string, unknown>[],
  mergeCalls: [] as unknown[][],
  inserted: [] as Record<string, unknown>[],
  emitted: [] as Record<string, unknown>[],
};

const realGit: typeof import("lib/git") = {
  ...(await import(`../git/index.ts?real=${"mcpGrantedLanding"}`)),
};
const realLanding: typeof import("lib/productGrant/grantedLanding") = {
  ...(await import(
    `../productGrant/grantedLanding.ts?real=${"mcpGrantedLanding"}`
  )),
};
const realStack: typeof import("lib/stack") = {
  ...(await import(`../stack/index.ts?real=${"mcpGrantedLanding"}`)),
};

const realProviders: typeof import("lib/providers") = {
  ...(await import(`../providers/index.ts?real=${"mcpGrantedLanding"}`)),
};

mock.module("lib/providers", () => ({
  ...realProviders,
  default: {
    emit: async (event: { type: string; data?: Record<string, unknown> }) => {
      state.emitted.push(event);
    },
  },
  billing: {},
}));

mock.module("lib/git", () => ({
  ...realGit,
  canReadRepository: async () => true,
  canWriteRepository: async () => state.canWrite,
  storageKeyFor: async () => ({ owner: "acme", name: "repo" }),
  repositoryService: {},
  gitService: { resolveRef: async () => HEAD },
}));

mock.module("lib/productGrant/grantedLanding", () => ({
  ...realLanding,
  grantedLandingRefusal: async (args: Record<string, unknown>) => {
    state.landingCalls.push(args);
    return state.refusal;
  },
}));

mock.module("lib/stack", () => ({
  ...realStack,
  stackService: {
    ...realStack.stackService,
    mergeChange: async (...args: unknown[]) => {
      state.mergeCalls.push(args);
      return {
        ok: true,
        changeId: CHANGE_ID,
        mode: "fast-forward",
        recordedTargetOid: HEAD,
        deferred: false,
      };
    },
  },
}));

// Bun module mocks are process-wide and outlive this file, so put the real
// exports back for the files that run after it. They are copied before any
// mock, since a mock also rewrites an already loaded module's live exports
afterAll(() => {
  mock.module("lib/providers", () => realProviders);
  mock.module("lib/git", () => realGit);
  mock.module("lib/productGrant/grantedLanding", () => realLanding);
  mock.module("lib/stack", () => realStack);
});

mock.module("lib/db/db", () => ({
  dbPool: {
    query: {
      repositoryTable: {
        findFirst: async () => ({
          id: REPO_ID,
          visibility: "private",
          ownerId: "owner-1",
          organizationId: null,
        }),
      },
      changeTable: {
        findFirst: async () => ({
          id: CHANGE_ID,
          repositoryId: REPO_ID,
          headBranch: "halcyon/site/abcd1234",
          commitSha: HEAD,
          pullRequestId: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
          stack: { baseBranch: "master" },
          repository: {
            id: REPO_ID,
            storageKey: null,
            slug: "site",
            ownerId: "owner-1",
            organizationId: null,
          },
        }),
      },
    },
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        state.inserted.push(values);
        return {
          onConflictDoUpdate: () => ({
            returning: async () => [
              { id: "check-1", required: true, ...values },
            ],
          }),
        };
      },
    }),
  },
}));

const { createArborMcpServer } = await import("./server");

import type { TokenScope } from "lib/auth/tokenScope";
import type { McpCaller } from "./auth";

const JOB_SCOPE: TokenScope = {
  permission: "write",
  repositories: [
    {
      repositoryId: REPO_ID,
      refPatterns: ["refs/heads/halcyon/**"],
      pathPatterns: null,
    },
  ],
};

const callerWith = (identityProviderId: string, scope: TokenScope) =>
  ({
    user: {
      id: "user-1",
      identityProviderId,
      username: "u",
      email: "u@example.test",
    },
    agent: null,
    scope,
    organizations: [],
    claimsSource: "identity",
  }) as unknown as McpCaller;

const connect = async (caller: McpCaller) => {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([
    client.connect(clientTransport),
    createArborMcpServer(caller).server.connect(serverTransport),
  ]);
  return client;
};

const call = async (
  client: Client,
  name: string,
  args: Record<string, unknown>,
) => {
  const result = (await client.callTool({ name, arguments: args })) as {
    content: { text?: string }[];
    isError?: boolean;
  };
  return {
    isError: Boolean(result.isError),
    text: result.content[0]?.text ?? "",
  };
};

beforeEach(() => {
  state.canWrite = true;
  state.refusal = null;
  state.landingCalls = [];
  state.mergeCalls = [];
  state.inserted = [];
  state.emitted = [];
});

describe("merge_change for a granted product", () => {
  test("lands through the checks-gated path, requiring a required check", async () => {
    const client = await connect(callerWith(HALCYON_SUB, JOB_SCOPE));

    const result = await call(client, "merge_change", { changeId: CHANGE_ID });

    expect(result.isError).toBe(false);
    expect(state.landingCalls).toHaveLength(1);
    expect(state.landingCalls[0]).toMatchObject({
      change: {
        id: CHANGE_ID,
        headBranch: "halcyon/site/abcd1234",
        commitSha: HEAD,
        baseBranch: "master",
      },
    });
    expect(state.mergeCalls).toEqual([
      [
        CHANGE_ID,
        "user-1",
        { granted: { productUserId: "user-1", recheck: expect.any(Function) } },
      ],
    ]);

    // mergeChange decides again just before the branch moves, freshly
    const [, , options] = state.mergeCalls[0] as [
      string,
      string,
      { granted: { recheck: () => Promise<string | null> } },
    ];
    const { recheck } = options.granted;
    expect(await recheck()).toBeNull();
    state.refusal = "landing-off";
    expect(await recheck()).toBe(
      realLanding.GRANTED_LANDING_MESSAGES["landing-off"],
    );
    expect(state.landingCalls).toHaveLength(3);
  });

  test("a refusal stops the merge with a plain message", async () => {
    state.refusal = "checks-not-passed";
    const client = await connect(callerWith(HALCYON_SUB, JOB_SCOPE));

    const result = await call(client, "merge_change", { changeId: CHANGE_ID });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("every required check must pass");
    expect(state.mergeCalls).toHaveLength(0);
  });

  test("takes the gated path even with a scope that covers the base branch", async () => {
    state.refusal = "not-granted";
    const client = await connect(
      callerWith(HALCYON_SUB, { permission: "write", repositories: null }),
    );

    expect(
      (await call(client, "merge_change", { changeId: CHANGE_ID })).isError,
    ).toBe(true);
    expect(state.landingCalls).toHaveLength(1);
    expect(state.mergeCalls).toHaveLength(0);
  });

  test("a person keeps the ordinary path: write access to the base branch", async () => {
    const person = crypto.randomUUID();

    const confined = await connect(callerWith(person, JOB_SCOPE));
    expect(
      (await call(confined, "merge_change", { changeId: CHANGE_ID })).isError,
    ).toBe(true);

    const unconfined = await connect(
      callerWith(person, { permission: "write", repositories: null }),
    );
    expect(
      (await call(unconfined, "merge_change", { changeId: CHANGE_ID })).isError,
    ).toBe(false);

    expect(state.landingCalls).toHaveLength(0);
    expect(state.mergeCalls).toEqual([[CHANGE_ID, "user-1"]]);
  });
});

describe("merge_change with an expected commit", () => {
  test("a granted product passes it to the checks-gated merge", async () => {
    const client = await connect(callerWith(HALCYON_SUB, JOB_SCOPE));

    const result = await call(client, "merge_change", {
      changeId: CHANGE_ID,
      expectedCommitSha: HEAD,
    });

    expect(result.isError).toBe(false);
    expect(state.landingCalls).toHaveLength(1);
    expect(state.mergeCalls).toEqual([
      [
        CHANGE_ID,
        "user-1",
        {
          granted: { productUserId: "user-1", recheck: expect.any(Function) },
          expectedCommitSha: HEAD,
        },
      ],
    ]);
  });

  test("a person passes it to the ordinary merge", async () => {
    const client = await connect(
      callerWith(crypto.randomUUID(), {
        permission: "write",
        repositories: null,
      }),
    );

    await call(client, "merge_change", {
      changeId: CHANGE_ID,
      expectedCommitSha: HEAD,
    });

    expect(state.mergeCalls).toEqual([
      [CHANGE_ID, "user-1", { expectedCommitSha: HEAD }],
    ]);
  });

  test("anything but a full commit id is refused before merging", async () => {
    const client = await connect(callerWith(HALCYON_SUB, JOB_SCOPE));

    const refused = await call(client, "merge_change", {
      changeId: CHANGE_ID,
      expectedCommitSha: "main",
    })
      .then((result) => result.isError)
      .catch(() => true);

    expect(refused).toBe(true);
    expect(state.mergeCalls).toHaveLength(0);
  });
});

describe("report_verification_check", () => {
  test("a granted product may not report a check", async () => {
    const client = await connect(callerWith(HALCYON_SUB, JOB_SCOPE));

    const refused = await call(client, "report_verification_check", {
      changeId: CHANGE_ID,
      name: "build",
      status: "passed",
    })
      .then((result) => result.isError)
      .catch(() => true);

    expect(refused).toBe(true);
    expect(state.inserted).toHaveLength(0);
    expect(state.emitted).toHaveLength(0);
  });

  test("anyone else with write access still may, naming the commit it ran on", async () => {
    const client = await connect(callerWith(crypto.randomUUID(), JOB_SCOPE));

    const result = await call(client, "report_verification_check", {
      changeId: CHANGE_ID,
      name: "build",
      status: "passed",
      commitSha: HEAD,
    });

    expect(result.isError).toBe(false);
    expect(state.inserted).toEqual([
      expect.objectContaining({ name: "build", commitSha: HEAD }),
    ]);
    expect(state.emitted).toEqual([
      {
        type: "arbor.verification_check.reported",
        data: {
          checkId: "check-1",
          changeId: CHANGE_ID,
          repositoryId: REPO_ID,
          name: "build",
          status: "passed",
          required: true,
          commitSha: HEAD,
        },
        organizationId: "owner-1",
        subject: CHANGE_ID,
      },
    ]);

    // without one it records none
    await call(client, "report_verification_check", {
      changeId: CHANGE_ID,
      name: "lint",
      status: "passed",
    });
    expect(state.inserted[1]).toMatchObject({ commitSha: null });
  });
});
