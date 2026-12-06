import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import { createAccountExportRoutes } from "./accountExport.routes";

import type { ExportDb } from "lib/accountExport/accountExport.service";

const KEY = "test-export-service-key";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const WORKSPACE_ID = "22222222-2222-4222-8222-222222222222";

/** A database that fails the test if the route reaches it */
const untouchableDb = {
  select: () => {
    throw new Error("the database must not be read");
  },
} as unknown as ExportDb;

const routes = (
  overrides: Partial<Parameters<typeof createAccountExportRoutes>[0]> = {},
) =>
  createAccountExportRoutes({
    serviceKey: () => KEY,
    db: untouchableDb,
    gitBaseUrl: "https://git.example.test",
    listRefs: async () => ({ branches: [], tags: [] }),
    ...overrides,
  });

const call = (
  app: ReturnType<typeof createAccountExportRoutes>,
  path: string,
  authorization?: string,
) =>
  app.handle(
    new Request(`http://localhost${path}`, {
      headers: authorization ? { authorization } : {},
    }),
  );

describe("GET /account-export/:userId authentication", () => {
  test("refuses with 503 when the service key is unset or blank", async () => {
    for (const key of [undefined, "", "  "]) {
      const res = await call(
        routes({ serviceKey: () => key }),
        `/account-export/${USER_ID}`,
        `Bearer ${KEY}`,
      );
      expect(res.status).toBe(503);
    }
  });

  test("refuses with 401 when the key is missing or wrong", async () => {
    const app = routes();
    expect((await call(app, `/account-export/${USER_ID}`)).status).toBe(401);
    expect(
      (await call(app, `/account-export/${USER_ID}`, "Bearer nope")).status,
    ).toBe(401);
    expect(
      (await call(app, `/account-export/${USER_ID}`, `Basic ${KEY}`)).status,
    ).toBe(401);
  });

  test("refuses a user's session token or access token", async () => {
    const app = routes();
    for (const token of [
      "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMTExMTExMSJ9.c2ln",
      "arbor_pat_0123456789abcdef",
    ]) {
      const res = await call(
        app,
        `/account-export/${USER_ID}`,
        `Bearer ${token}`,
      );
      expect(res.status).toBe(401);
    }
  });

  test("rejects ids that are not UUIDs with 400", async () => {
    const app = routes();
    expect(
      (await call(app, "/account-export/not-a-uuid", `Bearer ${KEY}`)).status,
    ).toBe(400);
    expect(
      (
        await call(
          app,
          `/account-export/${USER_ID}?personalWorkspaceId=nope`,
          `Bearer ${KEY}`,
        )
      ).status,
    ).toBe(400);
  });

  test("answers a database failure with a generic 500", async () => {
    const res = await call(
      routes({
        db: {
          select: () => {
            throw new Error("connect ECONNREFUSED 10.0.0.1:5432");
          },
        } as unknown as ExportDb,
      }),
      `/account-export/${USER_ID}`,
      `Bearer ${KEY}`,
    );
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).not.toContain("ECONNREFUSED");
    expect(JSON.parse(body)).toEqual({
      error: "Account data is unavailable, try again later",
    });
  });
});

/**
 * Against a real, migrated Postgres. Set ACCOUNT_EXPORT_TEST_DATABASE_URL to a
 * throwaway database to run it (its tables are truncated); skipped otherwise
 */
const TEST_DATABASE_URL = process.env.ACCOUNT_EXPORT_TEST_DATABASE_URL;

describe.skipIf(!TEST_DATABASE_URL)("account export against Postgres", () => {
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;

  // Seeded secrets that must never reach an archive
  const TOKEN_HASH =
    "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  const TOKEN_PREFIX = "arbor_pat_zz99";
  const SIGNED_AVATAR = "https://img.example.test/avatar.png?signature=SIGNED";
  const CHECK_LINK = "https://ci.example.test/run/1?token=CI_SECRET";

  const ids = {
    user: "",
    other: "",
    personalOrg: "",
    teamOrg: "",
  };

  const exportFor = async (
    path: string,
    pageSize = 2,
    listRefs = async () => ({
      branches: [{ name: "master", sha: "abc123", isDefault: true }],
      tags: [{ name: "v1.0.0", sha: "def456" }],
    }),
  ) => {
    const app = createAccountExportRoutes({
      serviceKey: () => KEY,
      db,
      gitBaseUrl: "https://git.example.test",
      listRefs,
      pageSize,
      now: () => new Date("2026-12-05T00:00:00.000Z"),
      logError: () => {},
    });
    return call(app, path, `Bearer ${KEY}`);
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
    db = drizzle({ client: pool, schema, casing: "snake_case" });

    await migrate(db, {
      migrationsFolder: join(import.meta.dir, "../generated/drizzle"),
    });

    const tables = await db.execute<{ tablename: string }>(
      sql`select tablename from pg_tables where schemaname = 'public'`,
    );
    const names = tables.rows.map((row) => `"${row.tablename}"`).join(", ");
    if (names) await db.execute(sql.raw(`truncate ${names} cascade`));

    const [user, other] = await db
      .insert(schema.userTable)
      .values([
        {
          identityProviderId: USER_ID,
          name: "Holder",
          username: "holder",
          email: "holder@example.test",
          bio: "hi",
          avatarUrl: SIGNED_AVATAR,
        },
        {
          identityProviderId: "33333333-3333-4333-8333-333333333333",
          name: "Other",
          username: "other",
          email: "other@example.test",
          avatarUrl: SIGNED_AVATAR,
        },
      ])
      .returning();
    ids.user = user!.id;
    ids.other = other!.id;

    const [personalOrg, teamOrg] = await db
      .insert(schema.organizationTable)
      .values([
        {
          idpOrganizationId: WORKSPACE_ID,
          name: "Holder",
          slug: "holder",
          isPersonal: true,
          avatarUrl: SIGNED_AVATAR,
          billingAccountId: "ba_internal",
        },
        {
          idpOrganizationId: "44444444-4444-4444-8444-444444444444",
          name: "Team",
          slug: "team",
        },
      ])
      .returning();
    ids.personalOrg = personalOrg!.id;
    ids.teamOrg = teamOrg!.id;

    await db.insert(schema.organizationMemberTable).values([
      { userId: ids.user, organizationId: ids.personalOrg, roles: ["owner"] },
      { userId: ids.user, organizationId: ids.teamOrg, roles: ["member"] },
    ]);

    // Five repositories in the personal workspace, so they span pages
    const workspaceRepos = await db
      .insert(schema.repositoryTable)
      .values(
        Array.from({ length: 5 }, (_, i) => ({
          ownerId: ids.user,
          organizationId: ids.personalOrg,
          name: `Workspace ${i}`,
          slug: `ws-${i}`,
          visibility: "private" as const,
        })),
      )
      .returning();

    const [, teamRepo, othersRepo] = await db
      .insert(schema.repositoryTable)
      .values([
        { ownerId: ids.user, name: "Mine", slug: "mine" },
        {
          ownerId: ids.user,
          organizationId: ids.teamOrg,
          name: "Team repo",
          slug: "team-repo",
        },
        { ownerId: ids.other, name: "Theirs", slug: "theirs" },
      ])
      .returning();

    const workspaceRepo = workspaceRepos[0]!;

    await db.insert(schema.repositoryCollaboratorTable).values([
      {
        repositoryId: workspaceRepo.id,
        userId: ids.other,
        permission: "write",
      },
      { repositoryId: othersRepo!.id, userId: ids.user, permission: "read" },
    ]);

    await db.insert(schema.branchProtectionRuleTable).values({
      repositoryId: workspaceRepo.id,
      refPattern: "master",
      requiredApprovals: 1,
    });

    const [token] = await db
      .insert(schema.personalAccessTokenTable)
      .values({
        userId: ids.user,
        name: "laptop",
        tokenHash: TOKEN_HASH,
        tokenPrefix: TOKEN_PREFIX,
        permission: "read",
      })
      .returning();
    await db.insert(schema.personalAccessTokenRepositoryTable).values({
      personalAccessTokenId: token!.id,
      repositoryId: workspaceRepo.id,
      refPatterns: ["refs/heads/agent/*"],
    });
    await db.insert(schema.personalAccessTokenTable).values({
      userId: ids.other,
      name: "someone else's",
      tokenHash: `${TOKEN_HASH.slice(0, -1)}1`,
      tokenPrefix: "arbor_pat_oth1",
    });

    const [pr] = await db
      .insert(schema.pullRequestTable)
      .values([
        {
          number: 1,
          repositoryId: workspaceRepo.id,
          authorId: ids.user,
          title: "Add feature",
          sourceBranch: "feat",
          targetBranch: "master",
        },
        {
          number: 1,
          repositoryId: othersRepo!.id,
          authorId: ids.user,
          title: "Fix their bug",
          sourceBranch: "fix",
          targetBranch: "master",
        },
        {
          number: 1,
          repositoryId: teamRepo!.id,
          authorId: ids.other,
          title: "Team-only change",
          sourceBranch: "team",
          targetBranch: "master",
        },
      ])
      .returning();

    await db.insert(schema.pullRequestCommentTable).values([
      { pullRequestId: pr!.id, authorId: ids.other, body: "Looks good" },
      { pullRequestId: pr!.id, authorId: ids.user, body: "Thanks" },
    ]);
    await db.insert(schema.pullRequestReviewTable).values({
      pullRequestId: pr!.id,
      reviewerId: ids.other,
      state: "approved",
    });

    const [stack] = await db
      .insert(schema.stackTable)
      .values({
        repositoryId: workspaceRepo.id,
        authorId: ids.user,
        title: "Stacked work",
      })
      .returning();
    const [change] = await db
      .insert(schema.changeTable)
      .values({
        stackId: stack!.id,
        repositoryId: workspaceRepo.id,
        title: "First change",
      })
      .returning();
    await db.insert(schema.verificationCheckTable).values({
      changeId: change!.id,
      name: "unit-tests",
      status: "passed",
      detailsUrl: CHECK_LINK,
    });

    await db.insert(schema.projectTable).values([
      {
        ownerId: ids.user,
        organizationId: ids.personalOrg,
        name: "Workspace project",
        slug: "ws-project",
      },
      {
        ownerId: ids.user,
        organizationId: ids.teamOrg,
        name: "Team project",
        slug: "team-project",
      },
    ]);

    await db.insert(schema.testerApplicationTable).values({
      userId: ids.user,
      answers: { useCase: "hobby" },
      status: "approved",
      ndaAccepted: true,
    });
    // migrating and seeding a fresh database outlasts the default hook timeout
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
  });

  test("streams the holder's data and personal workspace as valid JSON", async () => {
    const res = await exportFor(
      `/account-export/${USER_ID}?personalWorkspaceId=${WORKSPACE_ID}`,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("content-length")).toBeNull();

    const raw = await res.text();
    const body = JSON.parse(raw);

    expect(Object.keys(body)).toEqual([
      "product",
      "exportedAt",
      "user",
      "workspace",
      "notIncluded",
    ]);
    expect(body.product).toBe("Arbor");
    expect(body.exportedAt).toBe("2026-12-05T00:00:00.000Z");
    expect(body.notIncluded.length).toBeGreaterThan(0);
    for (const entry of body.notIncluded) {
      expect(Object.keys(entry).sort()).toEqual(["how", "what"]);
    }

    // The person
    expect(body.user.profile).toMatchObject({
      id: ids.user,
      username: "holder",
      email: "holder@example.test",
    });
    expect(body.user.profile.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(
      body.user.repositories.map((repo: { slug: string }) => repo.slug),
    ).toEqual(["mine"]);
    expect(body.user.accessTokens).toHaveLength(1);
    expect(body.user.accessTokens[0]).toMatchObject({
      name: "laptop",
      permission: "read",
      repositoryScopes: [{ refPatterns: ["refs/heads/agent/*"] }],
    });
    expect(
      body.user.pullRequests.map((p: { title: string }) => p.title).sort(),
    ).toEqual(["Add feature", "Fix their bug"]);
    expect(body.user.pullRequestComments).toHaveLength(1);
    expect(body.user.repositoryCollaborations).toEqual([
      expect.objectContaining({ repositorySlug: "theirs", permission: "read" }),
    ]);
    expect(
      body.user.workspaceMemberships
        .map((m: { workspaceId: string }) => m.workspaceId)
        .sort(),
    ).toEqual([WORKSPACE_ID, "44444444-4444-4444-8444-444444444444"]);
    expect(body.user.stacks).toHaveLength(1);
    expect(body.user.betaApplication).toMatchObject({
      status: "approved",
      answers: { useCase: "hobby" },
    });

    // The personal workspace, spanning pages (page size 2, five repositories)
    expect(body.workspace.workspaceId).toBe(WORKSPACE_ID);
    expect(body.workspace.settings).toMatchObject({
      name: "Holder",
      isPersonal: true,
    });
    const slugs = body.workspace.repositories
      .map((repo: { slug: string }) => repo.slug)
      .sort();
    expect(slugs).toEqual(["ws-0", "ws-1", "ws-2", "ws-3", "ws-4"]);

    const repo = body.workspace.repositories.find(
      (r: { slug: string }) => r.slug === "ws-0",
    );
    expect(repo.cloneUrl).toBe("https://git.example.test/holder/ws-0.git");
    expect(repo.refs.branches).toEqual([
      { name: "master", sha: "abc123", isDefault: true },
    ]);
    expect(repo.collaborators).toEqual([
      expect.objectContaining({ username: "other", permission: "write" }),
    ]);
    expect(repo.branchProtectionRules).toEqual([
      expect.objectContaining({ refPattern: "master", requiredApprovals: 1 }),
    ]);
    expect(repo.pullRequests).toHaveLength(1);
    expect(repo.pullRequests[0].comments).toHaveLength(2);
    expect(repo.pullRequests[0].reviews).toHaveLength(1);
    expect(repo.stacks[0].changes[0].verificationChecks).toEqual([
      expect.objectContaining({ name: "unit-tests", status: "passed" }),
    ]);
    expect(
      body.workspace.projects.map((p: { slug: string }) => p.slug),
    ).toEqual(["ws-project"]);

    // Only the given workspace and the person's own records
    expect(raw).not.toContain("team-repo");
    expect(raw).not.toContain("Team-only change");
    expect(raw).not.toContain("team-project");
    expect(raw).not.toContain("someone else's");
    expect(raw).not.toContain("other@example.test");

    // No secrets, credentials, or signed links
    expect(raw).not.toContain(TOKEN_HASH);
    expect(raw).not.toContain(TOKEN_HASH.slice(0, 16));
    expect(raw).not.toContain(TOKEN_PREFIX);
    expect(raw).not.toContain("arbor_pat_oth1");
    expect(raw).not.toContain("SIGNED");
    expect(raw).not.toContain("CI_SECRET");
    expect(raw).not.toContain("ba_internal");
    expect(raw).not.toMatch(/tokenHash|tokenPrefix|avatarUrl|detailsUrl/);
  });

  test("lists the person alone when no workspace is given", async () => {
    const res = await exportFor(`/account-export/${USER_ID}`);
    const body = JSON.parse(await res.text());

    expect(res.status).toBe(200);
    expect(body.workspace).toBeNull();
    expect(body.user.profile.username).toBe("holder");
  });

  test("returns an empty export for someone Arbor has never seen", async () => {
    const res = await exportFor(
      "/account-export/55555555-5555-4555-8555-555555555555?personalWorkspaceId=66666666-6666-4666-8666-666666666666",
    );
    const body = JSON.parse(await res.text());

    expect(res.status).toBe(200);
    expect(body.user.profile).toBeNull();
    expect(body.user.repositories).toEqual([]);
    expect(body.user.accessTokens).toEqual([]);
    expect(body.workspace).toEqual({
      workspaceId: "66666666-6666-4666-8666-666666666666",
      settings: null,
      repositories: [],
      projects: [],
      topics: [],
      agents: [],
      relationshipTypes: [],
    });
  });

  test("still exports a repository whose git storage cannot be read", async () => {
    const res = await exportFor(
      `/account-export/${USER_ID}?personalWorkspaceId=${WORKSPACE_ID}`,
      1000,
      async () => {
        throw new Error("storage unavailable");
      },
    );
    const body = JSON.parse(await res.text());

    expect(body.workspace.repositories).toHaveLength(5);
    expect(body.workspace.repositories[0].refs).toBeNull();
  });
});
