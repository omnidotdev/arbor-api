import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import { resolveUserFromToken } from "lib/auth/resolveUserFromToken";
import * as schema from "lib/db/schema";
import { DELETED_USER_NAME, deleteUserByIdentity } from "./deletion";

/**
 * Account deletion against a real, migrated Postgres: a deleted member's
 * workspace repositories and projects stay with their workspace under an
 * anonymized row, what was theirs alone goes, and an account with nothing in
 * any workspace is deleted outright.
 *
 * Runs against the Postgres at `IDP_DELETION_TEST_DATABASE_URL` (a throwaway
 * database, connected as a superuser). Rows are added with fresh ids, never
 * truncated. Skipped when the variable is unset
 */
const DATABASE_URL = process.env.IDP_DELETION_TEST_DATABASE_URL;

const pool = DATABASE_URL
  ? new Pool({ connectionString: DATABASE_URL, max: 4 })
  : null;
const db = (
  pool ? drizzle({ client: pool, schema, casing: "snake_case" }) : null
) as Parameters<typeof deleteUserByIdentity>[0];

const suffix = () => randomUUID().slice(0, 8);

const insertUser = async (username = `user-${suffix()}`) => {
  const [user] = await db
    .insert(schema.userTable)
    .values({
      identityProviderId: randomUUID(),
      name: `User ${username}`,
      username,
      email: `${suffix()}@example.com`,
      avatarUrl: "https://example.com/avatar.png",
      bio: "About me",
    })
    .returning();
  if (!user) throw new Error("user not inserted");
  return user;
};

const insertOrganization = async (isPersonal = false) => {
  const [organization] = await db
    .insert(schema.organizationTable)
    .values({ idpOrganizationId: `idp-org-${suffix()}`, isPersonal })
    .returning();
  if (!organization) throw new Error("organization not inserted");
  return organization;
};

const insertRepository = async (
  ownerId: string,
  organizationId: string | null,
) => {
  const slug = `repo-${suffix()}`;
  const [repository] = await db
    .insert(schema.repositoryTable)
    .values({ ownerId, organizationId, name: slug, slug })
    .returning();
  if (!repository) throw new Error("repository not inserted");
  return repository;
};

const insertProject = async (
  ownerId: string,
  organizationId: string | null,
) => {
  const [project] = await db
    .insert(schema.projectTable)
    .values({ ownerId, organizationId, name: "Project", slug: suffix() })
    .returning();
  if (!project) throw new Error("project not inserted");
  return project;
};

const findUser = async (id: string) =>
  (
    await db.select().from(schema.userTable).where(eq(schema.userTable.id, id))
  )[0];

const countRows = async (table: string, column: string, id: string) =>
  Number(
    (
      await (pool as Pool).query(
        `select count(*) from "${table}" where ${column} = $1`,
        [id],
      )
    ).rows[0].count,
  );

/** Sign in as `claims` the way a session token does, against the test database */
const signIn = (claims: {
  sub: string;
  email: string;
  preferred_username: string;
}) =>
  resolveUserFromToken(
    `token-${suffix()}`,
    db as unknown as Parameters<typeof resolveUserFromToken>[1],
    (async () => claims) as unknown as Parameters<
      typeof resolveUserFromToken
    >[2],
  );

describe.skipIf(!DATABASE_URL)("account deletion", () => {
  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "src/generated/drizzle" });
  });

  afterAll(async () => {
    await pool?.end();
  });

  test("deleting a member keeps the team's work and removes what was theirs alone", async () => {
    const member = await insertUser();
    const teammate = await insertUser();
    const team = await insertOrganization();

    const teamRepository = await insertRepository(member.id, team.id);
    const teamProject = await insertProject(member.id, team.id);
    const personalRepository = await insertRepository(member.id, null);
    const personalProject = await insertProject(member.id, null);

    const [pullRequest] = await db
      .insert(schema.pullRequestTable)
      .values({
        number: 1,
        repositoryId: teamRepository.id,
        authorId: member.id,
        title: "Change",
        sourceBranch: "feature",
        targetBranch: "master",
      })
      .returning();
    await db.insert(schema.pullRequestCommentTable).values({
      pullRequestId: pullRequest?.id as string,
      authorId: teammate.id,
      body: "Looks good",
    });
    await db.insert(schema.organizationMemberTable).values([
      { userId: member.id, organizationId: team.id, roles: ["owner"] },
      { userId: teammate.id, organizationId: team.id, roles: ["member"] },
    ]);
    await db.insert(schema.repositoryCollaboratorTable).values({
      repositoryId: teamRepository.id,
      userId: member.id,
    });
    await db.insert(schema.personalAccessTokenTable).values({
      userId: member.id,
      name: "Laptop",
      tokenHash: randomUUID(),
      tokenPrefix: "arb_",
    });
    const [personalAgent, teamAgent] = await db
      .insert(schema.agentTable)
      .values([
        { ownerId: member.id, name: "Mine", slug: `a-${suffix()}` },
        {
          ownerId: member.id,
          organizationId: team.id,
          name: "Team",
          slug: `a-${suffix()}`,
        },
      ])
      .returning();
    const [personalTopic, teamTopic] = await db
      .insert(schema.topicTable)
      .values([
        { ownerId: member.id, title: "Mine" },
        { ownerId: member.id, organizationId: team.id, title: "Team" },
      ])
      .returning();
    await db.insert(schema.testerApplicationTable).values({
      userId: member.id,
      answers: { useCase: "testing" },
    });

    const result = await deleteUserByIdentity(db, member.identityProviderId);

    expect(result).toEqual({
      deleted: 1,
      anonymized: true,
      repositoriesDeleted: 1,
      workspaceRepositoriesKept: 1,
      workspaceProjectsKept: 1,
    });

    // The team keeps its repository, project, agent, topic and discussion
    expect(await countRows("repository", "id", teamRepository.id)).toBe(1);
    expect(await countRows("project", "id", teamProject.id)).toBe(1);
    expect(await countRows("agent", "id", teamAgent?.id as string)).toBe(1);
    expect(await countRows("topic", "id", teamTopic?.id as string)).toBe(1);
    expect(
      await countRows("pull_request", "repository_id", teamRepository.id),
    ).toBe(1);

    // What was theirs alone goes
    expect(await countRows("repository", "id", personalRepository.id)).toBe(0);
    expect(await countRows("project", "id", personalProject.id)).toBe(0);
    expect(await countRows("agent", "id", personalAgent?.id as string)).toBe(0);
    expect(await countRows("topic", "id", personalTopic?.id as string)).toBe(0);
    for (const table of [
      "personal_access_token",
      "organization_member",
      "repository_collaborator",
      "tester_application",
    ])
      expect({
        table,
        rows: await countRows(table, "user_id", member.id),
      }).toEqual({ table, rows: 0 });

    // The row no longer names them or resolves to them. The username stays,
    // as the team repository's storage path is under it
    const row = await findUser(member.id);
    expect(row).toMatchObject({
      name: DELETED_USER_NAME,
      username: member.username,
      avatarUrl: null,
      bio: null,
    });
    expect(row?.email).toMatch(/^deleted-[0-9a-f]{24}@users\.invalid$/);
    expect(row?.identityProviderId).not.toBe(member.identityProviderId);

    // The teammate is untouched
    expect(await findUser(teammate.id)).toMatchObject({
      name: teammate.name,
      email: teammate.email,
    });
  });

  test("content in the personal workspace keeps the row too", async () => {
    const member = await insertUser();
    const personalWorkspace = await insertOrganization(true);
    const repository = await insertRepository(member.id, personalWorkspace.id);

    const result = await deleteUserByIdentity(db, member.identityProviderId);

    expect(result).toMatchObject({
      anonymized: true,
      workspaceRepositoriesKept: 1,
    });
    expect(await countRows("repository", "id", repository.id)).toBe(1);
    expect((await findUser(member.id))?.name).toBe(DELETED_USER_NAME);
  });

  test("an account with nothing in any workspace is deleted outright", async () => {
    const member = await insertUser();
    const personalRepository = await insertRepository(member.id, null);
    const personalProject = await insertProject(member.id, null);
    await db.insert(schema.personalAccessTokenTable).values({
      userId: member.id,
      name: "Laptop",
      tokenHash: randomUUID(),
      tokenPrefix: "arb_",
    });

    const result = await deleteUserByIdentity(db, member.identityProviderId);

    expect(result).toEqual({
      deleted: 1,
      anonymized: false,
      repositoriesDeleted: 1,
      workspaceRepositoriesKept: 0,
      workspaceProjectsKept: 0,
    });
    expect(await findUser(member.id)).toBeUndefined();
    expect(await countRows("repository", "id", personalRepository.id)).toBe(0);
    expect(await countRows("project", "id", personalProject.id)).toBe(0);
    expect(await countRows("personal_access_token", "user_id", member.id)).toBe(
      0,
    );
  });

  test("a second delivery changes nothing", async () => {
    const member = await insertUser();
    const team = await insertOrganization();
    await insertRepository(member.id, team.id);

    await deleteUserByIdentity(db, member.identityProviderId);
    const after = await findUser(member.id);

    const again = await deleteUserByIdentity(db, member.identityProviderId);

    expect(again).toEqual({
      deleted: 0,
      anonymized: false,
      repositoriesDeleted: 0,
      workspaceRepositoriesKept: 0,
      workspaceProjectsKept: 0,
    });
    expect(await findUser(member.id)).toEqual(after);
  });

  test("a new account whose handle is taken signs in under a suffix that stays", async () => {
    const holder = await insertUser();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const claims = {
      sub: randomUUID(),
      email: `${suffix()}@example.com`,
      preferred_username: holder.username,
    };

    try {
      const first = await signIn(claims);
      const second = await signIn(claims);

      expect(first?.user.username).toBe(
        `${holder.username}-${claims.sub.slice(0, 8)}`,
      );
      expect(second?.user.id).toBe(first?.user.id as string);
      expect(second?.user.username).toBe(first?.user.username as string);
    } finally {
      warn.mockRestore();
    }

    // The row holding the handle was never touched, let alone re-linked
    expect(await findUser(holder.id)).toEqual(holder);
  });

  test("a sign-in never rewrites an existing username", async () => {
    const member = await insertUser();

    const resolved = await signIn({
      sub: member.identityProviderId,
      email: member.email,
      preferred_username: `renamed-${suffix()}`,
    });

    expect(resolved?.user.id).toBe(member.id);
    expect((await findUser(member.id))?.username).toBe(member.username);
  });

  describe("under forced row-level security", () => {
    const ROLE = `arbor_deletion_tester_${suffix()}`;
    const PASSWORD = randomUUID();
    const FORCED = ["organization", "repository"];
    let constrained: Pool;

    beforeAll(async () => {
      if (!pool) return;
      await pool.query(`create role ${ROLE} login password '${PASSWORD}'`);
      await pool.query(`grant usage on schema public to ${ROLE}`);
      await pool.query(
        `grant select, insert, update, delete on all tables in schema public to ${ROLE}`,
      );
      for (const table of FORCED)
        await pool.query(`alter table "${table}" force row level security`);

      const url = new URL(DATABASE_URL as string);
      url.username = ROLE;
      url.password = PASSWORD;
      constrained = new Pool({ connectionString: url.toString(), max: 2 });
    });

    afterAll(async () => {
      if (!pool) return;
      await constrained?.end();
      for (const table of FORCED)
        await pool.query(`alter table "${table}" no force row level security`);
      await pool.query(`drop owned by ${ROLE}`);
      await pool.query(`drop role ${ROLE}`);
    });

    test("a delete that policies would filter fails loudly and changes nothing", async () => {
      const user = await insertUser();
      const personal = await insertRepository(user.id, null);
      await db
        .update(schema.repositoryTable)
        .set({ visibility: "private" })
        .where(eq(schema.repositoryTable.id, personal.id));

      const constrainedDb = drizzle({
        client: constrained,
        schema,
        casing: "snake_case",
      }) as unknown as typeof db;

      // Without the guard the private repository would be invisible to this
      // session, so the delete would skip it and still report success
      const failure = await deleteUserByIdentity(
        constrainedDb,
        user.identityProviderId,
      ).then(
        () => null,
        (err: unknown) => err as { cause?: { message?: string } },
      );

      // Drizzle wraps the driver error, so the policy message is on the cause
      expect(failure?.cause?.message).toMatch(/row-level security/);

      expect(await countRows("repository", "id", personal.id)).toBe(1);
      expect((await findUser(user.id))?.email).toBe(user.email);
    });
  });
});
