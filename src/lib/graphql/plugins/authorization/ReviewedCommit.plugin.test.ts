import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";

import { PgSimplifyInflectionPreset } from "@graphile/simplify-inflection";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import type { GraphQLSchema } from "graphql";
import type { SelectUser } from "lib/db/schema";

/**
 * Every review records the pull request's head it was given on, from the
 * server: on create, and on an update that sets its state, never from the
 * client. Set PRODUCT_GRANT_TEST_DATABASE_URL to a throwaway database to run
 * it (rows are added, never truncated); skipped otherwise. Git is stubbed for
 * this test's repository only
 */
const TEST_DATABASE_URL = process.env.PRODUCT_GRANT_TEST_DATABASE_URL;

const suffix = crypto.randomUUID().slice(0, 8);
const OWNER = `rc-owner-${suffix}`;
const BRANCH = "feature/x";
const HARMLESS = "e".repeat(40);
const MOVED = "f".repeat(40);

/** The stubbed head of BRANCH in this test's repository */
let head: string | null = HARMLESS;

const realGit: typeof import("lib/git") = {
  ...(await import(`../../../git/index.ts?real=${"reviewedCommit"}`)),
};
mock.module("lib/git", () => ({
  ...realGit,
  gitService: {
    ...realGit.gitService,
    resolveRef: async (owner: string, repo: string, ref: string) =>
      owner === OWNER
        ? ref === `refs/heads/${BRANCH}`
          ? head
          : null
        : realGit.gitService.resolveRef(owner, repo, ref),
  },
}));

// Bun module mocks are process-wide and outlive this file, so put the real
// exports back for the files that run after it. They are copied before any
// mock, since a mock also rewrites an already loaded module's live exports
afterAll(() => {
  mock.module("lib/git", () => realGit);
});

const { makeSchema } = await import("postgraphile");
const { createWithPgClient, makePgService } = await import(
  "postgraphile/adaptors/pg"
);
const { grafast } = await import("postgraphile/grafast");
const { PostGraphileAmberPreset } = await import("postgraphile/presets/amber");
const dbSchema = await import("lib/db/schema");
const { default: NoNodeIdMutationsPlugin } = await import(
  "./NoNodeIdMutations.plugin"
);
const { default: PullRequestReviewPlugin } = await import(
  "./PullRequestReview.plugin"
);
const { default: ReviewedCommitPlugin } = await import(
  "./ReviewedCommit.plugin"
);
const { default: SmartTagPlugin } = await import("./SmartTag.plugin");

const CREATE = `
  mutation ($pullRequestId: UUID!, $reviewerId: UUID!, $state: String!) {
    createPullRequestReview(
      input: { pullRequestReview: { pullRequestId: $pullRequestId, reviewerId: $reviewerId, state: $state } }
    ) {
      pullRequestReview { rowId }
    }
  }
`;

const UPDATE = `
  mutation ($rowId: UUID!, $patch: PullRequestReviewPatch!) {
    updatePullRequestReview(input: { rowId: $rowId, patch: $patch }) {
      pullRequestReview { rowId }
    }
  }
`;

describe.skipIf(!TEST_DATABASE_URL)(
  "the commit a pull request review was given on",
  () => {
    let pool: Pool;
    let db: ReturnType<typeof drizzle<typeof dbSchema>>;
    let schema: GraphQLSchema;
    let withPgClient: ReturnType<typeof createWithPgClient>;
    let reviewer: SelectUser;
    let pullRequestId: string;

    beforeAll(async () => {
      pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 4 });
      db = drizzle({ client: pool, schema: dbSchema, casing: "snake_case" });
      await migrate(db, {
        migrationsFolder: join(
          import.meta.dir,
          "../../../../generated/drizzle",
        ),
      });

      ({ schema } = await makeSchema({
        extends: [PostGraphileAmberPreset, PgSimplifyInflectionPreset],
        plugins: [
          SmartTagPlugin,
          NoNodeIdMutationsPlugin,
          PullRequestReviewPlugin,
          ReviewedCommitPlugin,
        ],
        pgServices: [makePgService({ pool })],
      }));
      withPgClient = createWithPgClient({ pool });

      const [owner, author, person] = await db
        .insert(dbSchema.userTable)
        .values(
          [OWNER, `rc-author-${suffix}`, `rc-reviewer-${suffix}`].map(
            (username) => ({
              identityProviderId: crypto.randomUUID(),
              name: username,
              username,
              email: `${username}@example.test`,
            }),
          ),
        )
        .returning();
      reviewer = person!;

      const [repository] = await db
        .insert(dbSchema.repositoryTable)
        .values({
          name: "site",
          slug: `rc-${suffix}`,
          visibility: "private",
          ownerId: owner!.id,
        })
        .returning();
      await db.insert(dbSchema.repositoryCollaboratorTable).values({
        repositoryId: repository!.id,
        userId: reviewer.id,
        permission: "write" as const,
      });
      const [pullRequest] = await db
        .insert(dbSchema.pullRequestTable)
        .values({
          number: 1,
          repositoryId: repository!.id,
          authorId: author!.id,
          title: "Fix",
          sourceBranch: BRANCH,
          targetBranch: "master",
        })
        .returning();
      pullRequestId = pullRequest!.id;
    }, 60_000);

    afterAll(async () => {
      await pool?.end();
    });

    const run = (source: string, variableValues: Record<string, unknown>) =>
      grafast({
        schema,
        source,
        variableValues,
        contextValue: {
          withPgClient,
          pgSettings: null,
          db,
          authzCache: new Map(),
          observer: reviewer,
          organizations: [],
        },
      }) as Promise<{
        data?: Record<string, any> | null;
        errors?: ReadonlyArray<{ message: string }>;
      }>;

    const recorded = async (rowId: string) =>
      (
        await db
          .select({ commitSha: dbSchema.pullRequestReviewTable.commitSha })
          .from(dbSchema.pullRequestReviewTable)
          .where(eq(dbSchema.pullRequestReviewTable.id, rowId))
      )[0]?.commitSha;

    test("records the head an approval was given on, and keeps it when the branch moves", async () => {
      head = HARMLESS;
      const created = await run(CREATE, {
        pullRequestId,
        reviewerId: reviewer.id,
        state: "approved",
      });
      expect(created.errors).toBeUndefined();
      const rowId = created.data?.createPullRequestReview.pullRequestReview
        .rowId as string;
      expect(await recorded(rowId)).toBe(HARMLESS);

      // The branch moves: the approval stays on the code its reviewer saw,
      // even when they edit its body
      head = MOVED;
      const edited = await run(UPDATE, { rowId, patch: { body: "lgtm" } });
      expect(edited.errors).toBeUndefined();
      expect(await recorded(rowId)).toBe(HARMLESS);

      // approving again is a review of the new head
      const again = await run(UPDATE, {
        rowId,
        patch: { state: "approved" },
      });
      expect(again.errors).toBeUndefined();
      expect(await recorded(rowId)).toBe(MOVED);
    });

    test("records none when the head cannot be resolved", async () => {
      head = null;
      const created = await run(CREATE, {
        pullRequestId,
        reviewerId: reviewer.id,
        state: "commented",
      });
      expect(created.errors).toBeUndefined();
      expect(
        await recorded(
          created.data?.createPullRequestReview.pullRequestReview.rowId,
        ),
      ).toBeNull();
    });

    test("never takes the commit from the client", async () => {
      head = HARMLESS;
      const claimed = await run(
        `mutation ($pullRequestId: UUID!, $reviewerId: UUID!) {
          createPullRequestReview(
            input: { pullRequestReview: { pullRequestId: $pullRequestId, reviewerId: $reviewerId, state: "approved", commitSha: "${MOVED}" } }
          ) { pullRequestReview { rowId } }
        }`,
        { pullRequestId, reviewerId: reviewer.id },
      );
      expect(claimed.errors?.[0]?.message).toContain("commitSha");

      const patched = await run(UPDATE, {
        rowId: crypto.randomUUID(),
        patch: { commitSha: MOVED },
      });
      expect(patched.errors?.[0]?.message).toContain("commitSha");
    });
  },
);
