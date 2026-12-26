import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import { DELETED_USER_NAME, deleteUserByIdentity } from "./deletion";

/**
 * Account deletion against a real, migrated Postgres: a deleted member's
 * workspace repositories and projects stay with their workspace, and only
 * what was theirs alone goes.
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

const insertUser = async () => {
  const tag = suffix();
  const [user] = await db
    .insert(schema.userTable)
    .values({
      identityProviderId: randomUUID(),
      name: `User ${tag}`,
      username: `user-${tag}`,
      email: `${tag}@example.com`,
      avatarUrl: "https://example.com/avatar.png",
      bio: "About me",
    })
    .returning();
  if (!user) throw new Error("user not inserted");
  return user;
};

const insertOrganization = async () => {
  const [organization] = await db
    .insert(schema.organizationTable)
    .values({ idpOrganizationId: `idp-org-${suffix()}` })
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

const repositoryExists = async (id: string) =>
  (
    await db
      .select({ id: schema.repositoryTable.id })
      .from(schema.repositoryTable)
      .where(eq(schema.repositoryTable.id, id))
  ).length === 1;

describe.skipIf(!DATABASE_URL)("account deletion", () => {
  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "src/generated/drizzle" });
  });

  afterAll(async () => {
    await pool?.end();
  });

  test("deleting a member keeps the team's repositories and projects", async () => {
    const member = await insertUser();
    const teammate = await insertUser();
    const team = await insertOrganization();

    const teamRepository = await insertRepository(member.id, team.id);
    const teamProject = await insertProject(member.id, team.id);
    const personalRepository = await insertRepository(member.id, null);
    const personalProject = await insertProject(member.id, null);

    // Work they did in the team's repository, and work a teammate did there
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

    const result = await deleteUserByIdentity(db, member.identityProviderId);

    expect(result).toEqual({
      deleted: 1,
      repositoriesDeleted: 1,
      workspaceRepositoriesKept: 1,
    });

    // The team keeps its repository, project and the discussion in it
    expect(await repositoryExists(teamRepository.id)).toBe(true);
    const projects = await db
      .select({ id: schema.projectTable.id })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, teamProject.id));
    expect(projects).toHaveLength(1);
    const pullRequests = await db
      .select({ id: schema.pullRequestTable.id })
      .from(schema.pullRequestTable)
      .where(eq(schema.pullRequestTable.repositoryId, teamRepository.id));
    expect(pullRequests).toHaveLength(1);

    // What was theirs alone goes
    expect(await repositoryExists(personalRepository.id)).toBe(false);
    const personalProjects = await db
      .select({ id: schema.projectTable.id })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, personalProject.id));
    expect(personalProjects).toHaveLength(0);
    for (const table of [
      schema.personalAccessTokenTable,
      schema.organizationMemberTable,
      schema.repositoryCollaboratorTable,
    ] as const) {
      const rows = await db
        .select()
        .from(table)
        .where(eq(table.userId, member.id));
      expect(rows).toHaveLength(0);
    }

    // The account no longer names them or resolves to them; the username
    // stays only as the team repository's storage path
    const placeholder = await findUser(member.id);
    expect(placeholder).toMatchObject({
      name: DELETED_USER_NAME,
      email: `deleted-${member.id}@users.invalid`,
      avatarUrl: null,
      bio: null,
      username: member.username,
    });
    expect(placeholder?.identityProviderId).not.toBe(member.identityProviderId);

    // The teammate is untouched
    expect(await findUser(teammate.id)).toMatchObject({
      name: teammate.name,
      email: teammate.email,
    });
  });

  test("an account with no workspace repositories loses its username too", async () => {
    const user = await insertUser();
    await insertRepository(user.id, null);

    const result = await deleteUserByIdentity(db, user.identityProviderId);

    expect(result).toEqual({
      deleted: 1,
      repositoriesDeleted: 1,
      workspaceRepositoriesKept: 0,
    });
    expect((await findUser(user.id))?.username).toBe(`deleted-${user.id}`);
  });

  test("a second delivery changes nothing", async () => {
    const user = await insertUser();
    const team = await insertOrganization();
    await insertRepository(user.id, team.id);

    await deleteUserByIdentity(db, user.identityProviderId);
    const after = await findUser(user.id);
    const again = await deleteUserByIdentity(db, user.identityProviderId);

    expect(again).toEqual({
      deleted: 0,
      repositoriesDeleted: 0,
      workspaceRepositoriesKept: 0,
    });
    expect(await findUser(user.id)).toEqual(after);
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
      await expect(
        deleteUserByIdentity(constrainedDb, user.identityProviderId),
      ).rejects.toThrow();

      expect(await repositoryExists(personal.id)).toBe(true);
      expect((await findUser(user.id))?.email).toBe(user.email);
    });
  });
});
