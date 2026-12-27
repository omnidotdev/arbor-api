import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

/**
 * `stackService.mergeChange` on a granted product's landing: only required
 * checks of the change's commit count, only approvals given on that commit
 * count (never the product's), and the grant is decided again just
 * before the base branch moves. The database and git are stubbed at their
 * modules; the landing decision itself is tested against Postgres in
 * lib/productGrant/grantedLanding.test.ts
 */

const COMMIT = "c".repeat(40);
const OTHER_COMMIT = "d".repeat(40);
const PRODUCT = "halcyon-user";

type Check = {
  name: string;
  status: string;
  required: boolean;
  commitSha: string | null;
};
type Review = {
  reviewerId: string;
  state: string;
  commitSha: string | null;
};

const state = {
  checks: [] as Check[],
  rules: [] as {
    refPattern: string;
    requiredApprovals: number;
    requirePassingChecks: boolean;
  }[],
  reviews: [] as Review[],
  merges: [] as unknown[][],
  // the change's commit as read under the row lock, and the locks taken
  lockedCommit: COMMIT as string | null,
  locks: [] as string[],
  writes: 0,
};

const change = {
  id: "change-1",
  stackId: "stack-1",
  repositoryId: "repo-1",
  parentChangeId: null,
  status: "open",
  title: "Fix",
  description: null,
  commitSha: COMMIT,
  pullRequestId: "pr-1",
  stack: { baseBranch: "master" },
  repository: {
    id: "repo-1",
    storageKey: null,
    slug: "site",
    ownerId: "owner-1",
    organizationId: null,
    owner: { username: "acme" },
  },
};

const realGit: typeof import("lib/git") = {
  ...(await import(`../git/index.ts?real=${"grantedMerge"}`)),
};
const realProviders: typeof import("lib/providers") = await import(
  `../providers/index.ts?real=${"grantedMerge"}`
);

mock.module("lib/git", () => ({
  ...realGit,
  repositoryService: { exists: async () => true },
  gitService: {
    resolveRef: async () => "a".repeat(40),
    mergeChangeIntoBranch: async (...args: unknown[]) => {
      state.merges.push(args);
      return { sha: COMMIT, refusal: null };
    },
  },
}));

// Bun module mocks are process-wide and outlive this file, so put the real
// exports back for the files that run after it. They are copied before any
// mock, since a mock also rewrites an already loaded module's live exports
afterAll(() => {
  mock.module("lib/git", () => realGit);
});

mock.module("lib/providers", () => ({
  ...realProviders,
  default: { emit: async () => {} },
}));

const chain = {
  set: () => ({
    where: async () => {
      state.writes++;
    },
  }),
};
let changeReads = 0;

const query = {
  // the change itself first, then "is any change in the stack still open"
  changeTable: {
    findFirst: async () => (changeReads++ === 0 ? change : null),
  },
  verificationCheckTable: { findMany: async () => state.checks },
  branchProtectionRuleTable: { findMany: async () => state.rules },
  pullRequestReviewTable: {
    findMany: async () =>
      state.reviews.filter((review) => review.state === "approved"),
  },
  userTable: {
    findFirst: async () => ({
      name: "Halcyon",
      email: "h@example.test",
      username: "halcyon",
    }),
  },
};

// the transaction the landing runs in: the same reads, plus a row lock
const tx = {
  query,
  update: () => chain,
  select: () => ({
    from: () => ({
      where: () => ({
        for: async (strength: string) => {
          state.locks.push(strength);
          return [{ commitSha: state.lockedCommit }];
        },
      }),
    }),
  }),
};

mock.module("lib/db/db", () => ({
  dbPool: {
    query,
    update: () => chain,
    transaction: async <T>(run: (transaction: typeof tx) => Promise<T>) =>
      run(tx),
  },
}));

const { stackService }: typeof import("./stack.service") = await import(
  `./stack.service.ts?real=${"grantedMerge"}`
);

const check = (overrides: Partial<Check> = {}): Check => ({
  name: "build",
  status: "passed",
  required: true,
  commitSha: COMMIT,
  ...overrides,
});

const review = (reviewerId: string, commitSha: string | null): Review => ({
  reviewerId,
  state: "approved",
  commitSha,
});

const merge = (
  recheck: () => Promise<string | null> = async () => null,
  expectedCommitSha?: string,
) =>
  stackService.mergeChange(change.id, PRODUCT, {
    granted: { productUserId: PRODUCT, recheck },
    expectedCommitSha,
  });

beforeEach(() => {
  state.checks = [];
  state.rules = [];
  state.reviews = [];
  state.merges = [];
  state.lockedCommit = COMMIT;
  state.locks = [];
  state.writes = 0;
  changeReads = 0;
});

describe("mergeChange for a granted landing", () => {
  test("counts only required checks of the change's commit", async () => {
    // passed, but of other code, or of no named commit
    for (const commitSha of [OTHER_COMMIT, null]) {
      changeReads = 0;
      state.checks = [check({ commitSha })];
      expect(await merge()).toMatchObject({
        ok: false,
        reason: "not-mergeable",
      });
    }
    expect(state.merges).toHaveLength(0);

    changeReads = 0;
    state.checks = [check()];
    expect(await merge()).toMatchObject({ ok: true });
    expect(state.merges).toHaveLength(1);
  });

  test("counts only approvals given on the change's commit, never the product's", async () => {
    state.checks = [check()];
    state.rules = [
      {
        refPattern: "master",
        requiredApprovals: 1,
        requirePassingChecks: true,
      },
    ];

    state.reviews = [
      // given on another head, or on one that could not be resolved
      review("a-person", OTHER_COMMIT),
      review("a-person", null),
      // the product approving itself
      review(PRODUCT, COMMIT),
    ];
    expect(await merge()).toMatchObject({
      ok: false,
      reason: "branch-protected",
    });

    changeReads = 0;
    state.reviews.push(review("a-person", COMMIT));
    expect(await merge()).toMatchObject({ ok: true });
  });

  test("decides the grant again just before the branch moves", async () => {
    state.checks = [check()];
    let rechecks = 0;

    const refused = await merge(async () => {
      rechecks++;
      return "Merging is not turned on for this product in this repository";
    });

    expect(rechecks).toBe(1);
    expect(refused).toEqual({
      ok: false,
      reason: "not-mergeable",
      blockingChecks: [
        "Merging is not turned on for this product in this repository",
      ],
    });
    expect(state.merges).toHaveLength(0);
  });
});

describe("mergeChange for everyone else", () => {
  test("keeps counting every check and every approval", async () => {
    state.checks = [check({ commitSha: null })];
    state.rules = [
      {
        refPattern: "master",
        requiredApprovals: 1,
        requirePassingChecks: true,
      },
    ];
    state.reviews = [review("a-person", null)];

    expect(await stackService.mergeChange(change.id, "a-person")).toMatchObject(
      { ok: true },
    );
  });
});

describe("mergeChange with an expected commit", () => {
  test("lands when the change is still on that commit, checked under a row lock", async () => {
    state.checks = [check({ commitSha: null })];

    expect(
      await stackService.mergeChange(change.id, "a-person", {
        expectedCommitSha: COMMIT,
      }),
    ).toMatchObject({ ok: true, recordedTargetOid: COMMIT });
    expect(state.locks).toEqual(["update"]);
    expect(state.merges).toHaveLength(1);
    expect(state.merges[0]?.[2]).toBe(COMMIT);
  });

  test("refuses as head-moved and lands nothing when the change is on another commit", async () => {
    state.checks = [check({ commitSha: null })];

    expect(
      await stackService.mergeChange(change.id, "a-person", {
        expectedCommitSha: OTHER_COMMIT,
      }),
    ).toEqual({ ok: false, reason: "head-moved" });
    expect(state.merges).toHaveLength(0);
    expect(state.writes).toBe(0);
  });

  test("refuses as head-moved when the commit moves before the row lock", async () => {
    state.checks = [check({ commitSha: null })];
    state.lockedCommit = OTHER_COMMIT;

    expect(
      await stackService.mergeChange(change.id, "a-person", {
        expectedCommitSha: COMMIT,
      }),
    ).toEqual({ ok: false, reason: "head-moved" });
    expect(state.locks).toEqual(["update"]);
    expect(state.merges).toHaveLength(0);
    expect(state.writes).toBe(0);
  });

  test("without one, lands the change's commit as before", async () => {
    state.checks = [check({ commitSha: null })];
    state.lockedCommit = OTHER_COMMIT;

    expect(await stackService.mergeChange(change.id, "a-person")).toMatchObject(
      { ok: true, recordedTargetOid: COMMIT },
    );
    expect(state.locks).toHaveLength(0);
    expect(state.merges).toHaveLength(1);
  });

  test("a granted landing honors it after its own landing rules", async () => {
    state.checks = [check()];

    expect(await merge(undefined, OTHER_COMMIT)).toEqual({
      ok: false,
      reason: "head-moved",
    });
    expect(state.merges).toHaveLength(0);

    changeReads = 0;
    state.lockedCommit = OTHER_COMMIT;
    expect(await merge(undefined, COMMIT)).toEqual({
      ok: false,
      reason: "head-moved",
    });
    expect(state.merges).toHaveLength(0);

    // the landing rules still apply first: a check of other code never counts
    changeReads = 0;
    state.lockedCommit = COMMIT;
    state.checks = [check({ commitSha: OTHER_COMMIT })];
    expect(await merge(undefined, COMMIT)).toMatchObject({
      ok: false,
      reason: "not-mergeable",
    });

    changeReads = 0;
    state.checks = [check()];
    expect(await merge(undefined, COMMIT)).toMatchObject({ ok: true });
    expect(state.merges).toHaveLength(1);
  });
});
