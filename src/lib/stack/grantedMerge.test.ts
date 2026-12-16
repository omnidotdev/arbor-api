import { beforeEach, describe, expect, mock, test } from "bun:test";

/**
 * `stackService.mergeChange` on a granted product's landing: only required
 * checks of the change's commit count, only approvals since the change took
 * its commit count (never the product's), and the grant is decided again just
 * before the base branch moves. The database and git are stubbed at their
 * modules; the landing decision itself is tested against Postgres in
 * lib/productGrant/grantedLanding.test.ts
 */

const COMMIT = "c".repeat(40);
const OTHER_COMMIT = "d".repeat(40);
const PRODUCT = "halcyon-user";
const CHANGE_AT = "2026-12-16T12:00:00.000Z";

type Check = {
  name: string;
  status: string;
  required: boolean;
  commitSha: string | null;
};
type Review = {
  reviewerId: string;
  state: string;
  submittedAt: string | null;
  createdAt: string;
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
  createdAt: CHANGE_AT,
  updatedAt: CHANGE_AT,
  stack: { baseBranch: "master" },
  repository: {
    slug: "site",
    ownerId: "owner-1",
    organizationId: null,
    owner: { username: "acme" },
  },
};

const realGit: typeof import("lib/git") = await import(
  `../git/index.ts?real=${"grantedMerge"}`
);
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

mock.module("lib/providers", () => ({
  ...realProviders,
  default: { emit: async () => {} },
}));

const chain = { set: () => ({ where: async () => undefined }) };
let changeReads = 0;

mock.module("lib/db/db", () => ({
  dbPool: {
    query: {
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
    },
    update: () => chain,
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

const review = (reviewerId: string, at: string): Review => ({
  reviewerId,
  state: "approved",
  submittedAt: at,
  createdAt: at,
});

const merge = (recheck: () => Promise<string | null> = async () => null) =>
  stackService.mergeChange(change.id, PRODUCT, {
    granted: { productUserId: PRODUCT, recheck },
  });

beforeEach(() => {
  state.checks = [];
  state.rules = [];
  state.reviews = [];
  state.merges = [];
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

  test("counts only approvals since the change took its commit, never the product's", async () => {
    state.checks = [check()];
    state.rules = [
      {
        refPattern: "master",
        requiredApprovals: 1,
        requirePassingChecks: true,
      },
    ];

    state.reviews = [
      // before the change took its commit: may have been of other code
      review("a-person", "2026-12-16T11:59:59.000Z"),
      // the product approving itself
      review(PRODUCT, "2026-12-16T13:00:00.000Z"),
    ];
    expect(await merge()).toMatchObject({
      ok: false,
      reason: "branch-protected",
    });

    changeReads = 0;
    state.reviews.push(review("a-person", CHANGE_AT));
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
    state.reviews = [review("a-person", "2026-12-16T11:00:00.000Z")];

    expect(await stackService.mergeChange(change.id, "a-person")).toMatchObject(
      { ok: true },
    );
  });
});
