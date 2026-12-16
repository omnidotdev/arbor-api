import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import { classifyRequiredChecks } from "lib/mergeQueue/queueGate";
import { grantedLandingRefusal } from "./grantedLanding";
import {
  grantRepositoryToProduct,
  setProductGrantLanding,
} from "./productGrant.service";

import type { ResolvedUser } from "lib/auth/resolveUserFromToken";
import type { TokenScope } from "lib/auth/tokenScope";
import type { dbPool } from "lib/db/db";
import type { SelectUser } from "lib/db/schema";
import type { LandingChange } from "./grantedLanding";

const HALCYON_SUB = "02ee38fc-a0c9-4804-b931-535e72bee6fb";
const HEAD = "c".repeat(40);

describe("classifyRequiredChecks with requireAtLeastOne", () => {
  test("no required check is pending, not vacuously passed", () => {
    const opts = { requireAtLeastOne: true };
    expect(classifyRequiredChecks([], opts)).toBe("pending");
    expect(
      classifyRequiredChecks([{ status: "passed", required: false }], opts),
    ).toBe("pending");
    expect(
      classifyRequiredChecks([{ status: "passed", required: true }], opts),
    ).toBe("passed");
    expect(
      classifyRequiredChecks([{ status: "failed", required: true }], opts),
    ).toBe("failed");
  });

  test("other callers keep the vacuous pass", () => {
    expect(classifyRequiredChecks([])).toBe("passed");
  });
});

describe("grantedLandingRefusal refuses before reaching the database", () => {
  const db = {} as typeof dbPool;
  const change: LandingChange = {
    id: "c",
    repositoryId: "r",
    headBranch: "halcyon/x",
    commitSha: HEAD,
    pullRequestId: null,
    baseBranch: "master",
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  };

  test("a caller that is not a grantable product", async () => {
    expect(
      await grantedLandingRefusal({
        user: { id: "u", identityProviderId: crypto.randomUUID() },
        scope: { permission: "write", repositories: null },
        change,
        db,
        resolveBranchTip: async () => HEAD,
      }),
    ).toBe("not-granted");
  });
});

/**
 * Against a real, migrated Postgres. Set PRODUCT_GRANT_TEST_DATABASE_URL to a
 * throwaway database to run it (its tables are truncated); skipped otherwise
 */
const TEST_DATABASE_URL = process.env.PRODUCT_GRANT_TEST_DATABASE_URL;

describe.skipIf(!TEST_DATABASE_URL)(
  "granted product landing against Postgres",
  () => {
    let pool: Pool;
    let db: typeof dbPool;
    let halcyon: SelectUser;
    let admin: SelectUser;
    let reviewer: SelectUser;
    let repositoryId: string;
    let otherRepositoryId: string;
    let member: ResolvedUser;
    let change: LandingChange;
    let tip: string | null;
    let grantId: string;

    /** A job token for the site repository, as `mintProductRepositoryToken` mints */
    const jobScope = (
      overrides: Partial<TokenScope> = {},
      refPatterns = ["refs/heads/halcyon/**"],
    ): TokenScope => ({
      permission: "write",
      repositories: [{ repositoryId, refPatterns, pathPatterns: null }],
      ...overrides,
    });

    const refusal = (scope: TokenScope = jobScope(), user = halcyon) =>
      grantedLandingRefusal({
        user,
        scope,
        change,
        db,
        resolveBranchTip: async () => tip,
      });

    // An administrator, signed in to Arbor
    const setLanding = (enabled: boolean) =>
      setProductGrantLanding({
        observer: admin,
        scope: { permission: "write", repositories: null },
        claimsSource: "identity",
        organizations: member.organizations,
        repositoryId,
        grantId,
        enabled,
        db,
      });

    const addCheck = (
      name: string,
      status: string,
      required = true,
      commitSha: string | null = HEAD,
    ) =>
      db
        .insert(schema.verificationCheckTable)
        .values({ changeId: change.id, name, status, required, commitSha });

    beforeAll(async () => {
      pool = new Pool({ connectionString: TEST_DATABASE_URL });
      db = drizzle({
        client: pool,
        schema,
        casing: "snake_case",
      }) as unknown as typeof dbPool;

      await migrate(db as never, {
        migrationsFolder: join(import.meta.dir, "../../generated/drizzle"),
      });
      const tables = await db.execute<{ tablename: string }>(
        sql`select tablename from pg_tables where schemaname = 'public'`,
      );
      const names = tables.rows.map((row) => `"${row.tablename}"`).join(", ");
      if (names) await db.execute(sql.raw(`truncate ${names} cascade`));

      [halcyon, admin, reviewer] = (await db
        .insert(schema.userTable)
        .values([
          {
            identityProviderId: HALCYON_SUB,
            name: "Halcyon",
            username: "halcyon",
            email: "halcyon@example.test",
          },
          {
            identityProviderId: crypto.randomUUID(),
            name: "admin",
            username: "admin",
            email: "admin@example.test",
          },
          {
            identityProviderId: crypto.randomUUID(),
            name: "reviewer",
            username: "reviewer",
            email: "reviewer@example.test",
          },
        ])
        .returning()) as [SelectUser, SelectUser, SelectUser];

      const [acme] = await db
        .insert(schema.organizationTable)
        .values({ idpOrganizationId: "idp-acme", slug: "acme" })
        .returning();
      const rows = await db
        .insert(schema.repositoryTable)
        .values(
          (["site", "other"] as const).map((slug) => ({
            name: slug,
            slug,
            visibility: "private" as const,
            ownerId: admin.id,
            organizationId: acme!.id,
          })),
        )
        .returning();
      repositoryId = rows.find((row) => row.slug === "site")!.id;
      otherRepositoryId = rows.find((row) => row.slug === "other")!.id;

      member = {
        user: admin,
        organizations: [
          {
            id: "idp-acme",
            name: "acme",
            slug: "acme",
            type: "team",
            roles: ["admin"],
            teams: [],
          },
        ],
        scope: { permission: "write", repositories: null },
        claimsSource: "identity",
      };
      const granted = await grantRepositoryToProduct({
        observer: halcyon,
        scope: { permission: "read", repositories: null },
        memberToken: "member-token",
        repositoryId,
        db,
        resolveMember: async () => member,
        emit: async () => {},
      });
      expect(granted.error).toBeNull();
      grantId = granted.grant!.rowId;
    });

    beforeEach(async () => {
      await db.execute(
        sql`truncate "verification_check", "change", "stack", "pull_request_review", "pull_request", "branch_protection_rule" cascade`,
      );
      expect((await setLanding(true)).error).toBeNull();

      const [stack] = await db
        .insert(schema.stackTable)
        .values({ repositoryId, authorId: halcyon.id, title: "Fix" })
        .returning();
      const [pullRequest] = await db
        .insert(schema.pullRequestTable)
        .values({
          number: 1,
          repositoryId,
          authorId: halcyon.id,
          title: "Fix",
          sourceBranch: "halcyon/site/abcd1234",
          targetBranch: "master",
        })
        .returning();
      const [row] = await db
        .insert(schema.changeTable)
        .values({
          stackId: stack!.id,
          repositoryId,
          title: "Fix",
          headBranch: "halcyon/site/abcd1234",
          commitSha: HEAD,
          pullRequestId: pullRequest!.id,
        })
        .returning();
      change = {
        id: row!.id,
        repositoryId,
        headBranch: row!.headBranch,
        commitSha: row!.commitSha,
        pullRequestId: row!.pullRequestId,
        baseBranch: "master",
        createdAt: row!.createdAt,
        updatedAt: row!.updatedAt,
      };
      tip = HEAD;
    });

    afterAll(async () => {
      await pool?.end();
    });

    test("lands when every required check passed", async () => {
      await addCheck("build", "passed");
      await addCheck("preview", "failed", false);

      expect(await refusal()).toBeNull();
    });

    test("refuses a change with no required check", async () => {
      expect(await refusal()).toBe("checks-not-passed");

      // an optional check that passed does not count
      await addCheck("preview", "passed", false);
      expect(await refusal()).toBe("checks-not-passed");
    });

    test("counts only checks of the commit that lands", async () => {
      // passed, but of other code, or naming no commit
      await addCheck("build", "passed", true, "d".repeat(40));
      await addCheck("lint", "passed", true, null);
      expect(await refusal()).toBe("checks-not-passed");

      // one of this commit lands it; the others are of other code and
      // neither count nor block
      await addCheck("test", "passed");
      expect(await refusal()).toBeNull();

      // a failure of this commit blocks
      await addCheck("e2e", "failed");
      expect(await refusal()).toBe("checks-not-passed");
    });

    test("refuses while a required check is pending", async () => {
      await addCheck("build", "passed");
      await addCheck("e2e", "running");

      expect(await refusal()).toBe("checks-not-passed");
    });

    test("refuses when a required check failed", async () => {
      await addCheck("build", "failed");

      expect(await refusal()).toBe("checks-not-passed");
    });

    test("refuses when the base branch requires an approval it lacks", async () => {
      await addCheck("build", "passed");
      await db.insert(schema.branchProtectionRuleTable).values({
        repositoryId,
        refPattern: "master",
        requiredApprovals: 1,
      });

      expect(await refusal()).toBe("branch-protected");

      // the product's own approval does not count
      await db.insert(schema.pullRequestReviewTable).values({
        pullRequestId: change.pullRequestId!,
        reviewerId: halcyon.id,
        state: "approved",
      });
      expect(await refusal()).toBe("branch-protected");

      // a person's approval does
      await db.insert(schema.pullRequestReviewTable).values({
        pullRequestId: change.pullRequestId!,
        reviewerId: reviewer.id,
        state: "approved",
      });
      expect(await refusal()).toBeNull();

      // until the change takes a new commit: the approval was of the old one
      change = {
        ...change,
        updatedAt: new Date(Date.now() + 60_000).toISOString(),
      };
      expect(await refusal()).toBe("branch-protected");
    });

    test("an approval from before the change took its commit never counts", async () => {
      await addCheck("build", "passed");
      await db.insert(schema.branchProtectionRuleTable).values({
        repositoryId,
        refPattern: "master",
        requiredApprovals: 1,
      });
      await db.insert(schema.pullRequestReviewTable).values({
        pullRequestId: change.pullRequestId!,
        reviewerId: reviewer.id,
        state: "approved",
        submittedAt: new Date(Date.parse(change.createdAt) - 60_000),
      });

      expect(await refusal()).toBe("branch-protected");
    });

    test("refuses when landing is off for the grant", async () => {
      await addCheck("build", "passed");
      await setLanding(false);

      expect(await refusal()).toBe("landing-off");
    });

    test("refuses a head outside the token's branches", async () => {
      await addCheck("build", "passed");
      for (const headBranch of ["feature/x", "master", null]) {
        change = { ...change, headBranch };
        expect(await refusal()).toBe("head-outside-scope");
      }
    });

    test("refuses when the head branch no longer points at the change's commit", async () => {
      await addCheck("build", "passed");
      tip = "d".repeat(40);
      expect(await refusal()).toBe("head-moved");

      tip = null;
      expect(await refusal()).toBe("head-moved");
    });

    test("refuses anything but a write job token inside the grant", async () => {
      await addCheck("build", "passed");

      // the product's own unconfined token
      expect(await refusal({ permission: "write", repositories: null })).toBe(
        "not-granted",
      );
      // a read job token
      expect(await refusal(jobScope({ permission: "read" }))).toBe(
        "not-granted",
      );
      // refs wider than the grant's
      expect(await refusal(jobScope({}, ["refs/heads/**"]))).toBe(
        "not-granted",
      );
      // a token for another repository
      expect(
        await refusal({
          permission: "write",
          repositories: [
            {
              repositoryId: otherRepositoryId,
              refPatterns: ["refs/heads/halcyon/**"],
              pathPatterns: null,
            },
          ],
        }),
      ).toBe("not-granted");
      // a person, even with the same scope
      expect(await refusal(jobScope(), admin)).toBe("not-granted");
    });

    test("refuses after the grant is revoked", async () => {
      await addCheck("build", "passed");
      await db
        .update(schema.productRepositoryGrantTable)
        .set({ revokedAt: new Date().toISOString() })
        .where(
          eq(schema.productRepositoryGrantTable.repositoryId, repositoryId),
        );

      expect(await refusal()).toBe("not-granted");

      await db
        .update(schema.productRepositoryGrantTable)
        .set({ revokedAt: null })
        .where(
          eq(schema.productRepositoryGrantTable.repositoryId, repositoryId),
        );
    });
  },
);
