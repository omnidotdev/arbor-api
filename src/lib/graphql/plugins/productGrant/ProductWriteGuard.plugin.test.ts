import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { PgSimplifyInflectionPreset } from "@graphile/simplify-inflection";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { makeSchema } from "postgraphile";
import { createWithPgClient, makePgService } from "postgraphile/adaptors/pg";
import { grafast } from "postgraphile/grafast";
import { PostGraphileAmberPreset } from "postgraphile/presets/amber";

import * as dbSchema from "lib/db/schema";
import NoNodeIdMutationsPlugin from "../authorization/NoNodeIdMutations.plugin";
import PullRequestReviewPlugin from "../authorization/PullRequestReview.plugin";
import StackPlugin from "../authorization/Stack.plugin";
import ProductWriteGuardPlugin from "./ProductWriteGuard.plugin";

import type { GraphQLSchema } from "graphql";
import type { SelectUser } from "lib/db/schema";

/**
 * A granted product never reports a check or reviews a pull request over
 * GraphQL, even when it also holds write access as a collaborator (which the
 * ordinary authorization would accept). Set PRODUCT_GRANT_TEST_DATABASE_URL
 * to a throwaway database to run it (rows are added, never truncated);
 * skipped otherwise
 */
const TEST_DATABASE_URL = process.env.PRODUCT_GRANT_TEST_DATABASE_URL;

const HALCYON_SUB = "02ee38fc-a0c9-4804-b931-535e72bee6fb";

const CREATE_CHECK = `
  mutation ($changeId: UUID!) {
    createVerificationCheck(
      input: { verificationCheck: { changeId: $changeId, name: "build", status: "passed" } }
    ) {
      verificationCheck { rowId }
    }
  }
`;

const UPDATE_CHANGE = `
  mutation ($rowId: UUID!) {
    updateChange(input: { rowId: $rowId, patch: { commitSha: "${"d".repeat(40)}" } }) {
      change { rowId }
    }
  }
`;

const CREATE_REVIEW = `
  mutation ($pullRequestId: UUID!, $reviewerId: UUID!) {
    createPullRequestReview(
      input: { pullRequestReview: { pullRequestId: $pullRequestId, reviewerId: $reviewerId, state: "commented" } }
    ) {
      pullRequestReview { rowId }
    }
  }
`;

describe.skipIf(!TEST_DATABASE_URL)(
  "granted products and GraphQL check and review writes",
  () => {
    let pool: Pool;
    let db: ReturnType<typeof drizzle<typeof dbSchema>>;
    let schema: GraphQLSchema;
    let withPgClient: ReturnType<typeof createWithPgClient>;
    let product: SelectUser;
    let person: SelectUser;
    let changeId: string;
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
          NoNodeIdMutationsPlugin,
          StackPlugin,
          PullRequestReviewPlugin,
          ProductWriteGuardPlugin,
        ],
        pgServices: [makePgService({ pool })],
      }));
      withPgClient = createWithPgClient({ pool });

      // The product row may exist from another suite: reuse it
      const suffix = crypto.randomUUID().slice(0, 8);
      const [productRow] = await db
        .insert(dbSchema.userTable)
        .values({
          identityProviderId: HALCYON_SUB,
          name: "Halcyon",
          username: "halcyon",
          email: "halcyon@example.test",
        })
        .onConflictDoUpdate({
          target: dbSchema.userTable.identityProviderId,
          set: { name: "Halcyon" },
        })
        .returning();
      product = productRow!;
      const [owner, reviewer] = await db
        .insert(dbSchema.userTable)
        .values(
          ["owner", "reviewer"].map((name) => ({
            identityProviderId: crypto.randomUUID(),
            name,
            username: `${name}-${suffix}`,
            email: `${name}-${suffix}@example.test`,
          })),
        )
        .returning();
      person = reviewer!;

      const [repository] = await db
        .insert(dbSchema.repositoryTable)
        .values({
          name: "site",
          slug: `guard-${suffix}`,
          visibility: "private",
          ownerId: owner!.id,
        })
        .returning();
      // Both hold write as collaborators: only identity tells them apart
      await db.insert(dbSchema.repositoryCollaboratorTable).values(
        [product, person].map((user) => ({
          repositoryId: repository!.id,
          userId: user.id,
          permission: "write" as const,
        })),
      );
      const [stack] = await db
        .insert(dbSchema.stackTable)
        .values({
          repositoryId: repository!.id,
          authorId: owner!.id,
          title: "Fix",
        })
        .returning();
      const [change] = await db
        .insert(dbSchema.changeTable)
        .values({
          stackId: stack!.id,
          repositoryId: repository!.id,
          title: "Fix",
        })
        .returning();
      changeId = change!.id;
      const [pullRequest] = await db
        .insert(dbSchema.pullRequestTable)
        .values({
          number: 1,
          repositoryId: repository!.id,
          authorId: owner!.id,
          title: "Fix",
          sourceBranch: "fix",
          targetBranch: "master",
        })
        .returning();
      pullRequestId = pullRequest!.id;
    }, 60_000);

    afterAll(async () => {
      await pool?.end();
    });

    const as = (
      observer: SelectUser,
      source: string,
      variableValues: Record<string, unknown>,
    ) =>
      grafast({
        schema,
        source,
        variableValues,
        contextValue: {
          withPgClient,
          pgSettings: null,
          db,
          authzCache: new Map(),
          observer,
          organizations: [],
        },
      }) as Promise<{
        data?: Record<string, any> | null;
        errors?: ReadonlyArray<{ message: string }>;
      }>;

    const checksOnChange = () =>
      db.query.verificationCheckTable.findMany({
        where: (table, { eq }) => eq(table.changeId, changeId),
      });

    test("a product collaborator may not report a check", async () => {
      const refused = await as(product, CREATE_CHECK, { changeId });
      expect(refused.errors?.[0]?.message).toBe("Unauthorized");
      expect(await checksOnChange()).toEqual([]);

      // the same access as a person does
      const allowed = await as(person, CREATE_CHECK, { changeId });
      expect(allowed.errors).toBeUndefined();
      expect(await checksOnChange()).toHaveLength(1);
    });

    test("a product collaborator may not review a pull request", async () => {
      const refused = await as(product, CREATE_REVIEW, {
        pullRequestId,
        reviewerId: product.id,
      });
      expect(refused.errors?.[0]?.message).toBe("Unauthorized");

      const allowed = await as(person, CREATE_REVIEW, {
        pullRequestId,
        reviewerId: person.id,
      });
      expect(allowed.errors).toBeUndefined();
    });

    test("a product collaborator may not rewrite a change", async () => {
      const refused = await as(product, UPDATE_CHANGE, { rowId: changeId });
      expect(refused.errors?.[0]?.message).toBe("Unauthorized");
      const [row] = await db
        .select({ commitSha: dbSchema.changeTable.commitSha })
        .from(dbSchema.changeTable)
        .where(eq(dbSchema.changeTable.id, changeId));
      expect(row?.commitSha).toBeNull();

      const allowed = await as(person, UPDATE_CHANGE, { rowId: changeId });
      expect(allowed.errors).toBeUndefined();
    });
  },
);
