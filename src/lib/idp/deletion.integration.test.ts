import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import { resolveRepositoryRedirect } from "lib/git/gitAccess";
import { createRepository } from "lib/repository/createRepository";
import { DELETED_USER_NAME, deleteUserByIdentity } from "./deletion";
import {
  STUCK_TASK_ATTEMPTS,
  sweepRepositoryStorageTasks,
} from "./storageTasks";
import { changeUsername } from "./usernameChange";

import type { StorageTaskDeps } from "./storageTasks";

/**
 * Account deletion against a real, migrated Postgres: a deleted member's
 * workspace repositories and projects stay with their workspace (their
 * storage moved to the placeholder's path, the old path redirected), what was
 * theirs alone goes (git storage included), and storage work that fails is
 * finished by the sweep.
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

/** In-memory storage: a set of `{owner}/{slug}` paths that hold a repository */
const fakeStorage = (failures: { move?: number; purge?: number } = {}) => {
  const paths = new Set<string>();
  const unindexed: string[] = [];
  let moveFailures = failures.move ?? 0;
  let purgeFailures = failures.purge ?? 0;

  const deps: StorageTaskDeps = {
    purgeStorage: async (owner, slug) => {
      if (purgeFailures > 0) {
        purgeFailures--;
        throw new Error("storage unavailable");
      }
      paths.delete(`${owner}/${slug}`);
    },
    moveStorage: async (owner, slug, newOwner) => {
      if (moveFailures > 0) {
        moveFailures--;
        throw new Error("storage unavailable");
      }
      const from = `${owner}/${slug}`;
      const to = `${newOwner}/${slug}`;
      if (!paths.has(from)) return paths.has(to);
      if (paths.has(to)) throw new Error("both paths hold storage");
      paths.delete(from);
      paths.add(to);
      return true;
    },
    unindex: async (repositoryId) => {
      unindexed.push(repositoryId);
    },
  };

  return { paths, unindexed, deps };
};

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
  slug = `repo-${suffix()}`,
) => {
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

/** A placeholder username: random, never derived from the row id */
const PLACEHOLDER = /^deleted-[0-9a-f]{24}$/;

/** The username a deleted account's placeholder was given */
const placeholderOf = async (id: string) => {
  const username = (await findUser(id))?.username ?? "";
  expect(username).toMatch(PLACEHOLDER);
  expect(username).not.toContain(id);
  return username;
};

const repositoryExists = async (id: string) =>
  (
    await db
      .select({ id: schema.repositoryTable.id })
      .from(schema.repositoryTable)
      .where(eq(schema.repositoryTable.id, id))
  ).length === 1;

const tasksFor = (repositoryIds: string[]) =>
  db
    .select()
    .from(schema.repositoryStorageTaskTable)
    .where(
      inArray(schema.repositoryStorageTaskTable.repositoryId, repositoryIds),
    );

/** Let a task's retry wait run out, so the sweep picks it up */
const makeDue = (repositoryId: string) =>
  db
    .update(schema.repositoryStorageTaskTable)
    .set({ lastAttemptAt: new Date(Date.now() - 7 * 3600_000).toISOString() })
    .where(eq(schema.repositoryStorageTaskTable.repositoryId, repositoryId));

const countRows = async (table: string, column: string, id: string) =>
  Number(
    (
      await (pool as Pool).query(
        `select count(*) from "${table}" where ${column} = $1`,
        [id],
      )
    ).rows[0].count,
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
    const storage = fakeStorage();

    const teamRepository = await insertRepository(member.id, team.id);
    const teamProject = await insertProject(member.id, team.id);
    const personalRepository = await insertRepository(member.id, null);
    const personalProject = await insertProject(member.id, null);
    storage.paths.add(`${member.username}/${teamRepository.slug}`);
    storage.paths.add(`${member.username}/${personalRepository.slug}`);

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

    const result = await deleteUserByIdentity(
      db,
      member.identityProviderId,
      storage.deps,
    );

    expect(result).toEqual({
      deleted: 1,
      repositoriesDeleted: 1,
      workspaceRepositoriesKept: 1,
      storageDone: 2,
      storagePending: 0,
    });

    const placeholder = await placeholderOf(member.id);

    // The team keeps its repository, project, agent, topic and discussion
    expect(await repositoryExists(teamRepository.id)).toBe(true);
    expect(await countRows("project", "id", teamProject.id)).toBe(1);
    expect(await countRows("agent", "id", teamAgent?.id as string)).toBe(1);
    expect(await countRows("topic", "id", teamTopic?.id as string)).toBe(1);
    expect(
      await countRows("pull_request", "repository_id", teamRepository.id),
    ).toBe(1);

    // Its storage moved to the placeholder's path, and the old path
    // redirects there
    expect([...storage.paths]).toEqual([
      `${placeholder}/${teamRepository.slug}`,
    ]);
    expect(
      await resolveRepositoryRedirect(member.username, teamRepository.slug, db),
    ).toEqual({ owner: placeholder, repo: teamRepository.slug });

    // What was theirs alone goes, git storage and search documents included
    expect(await repositoryExists(personalRepository.id)).toBe(false);
    expect(storage.unindexed).toEqual([personalRepository.id]);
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

    // The account no longer names them or resolves to them
    const row = await findUser(member.id);
    expect(row).toMatchObject({
      name: DELETED_USER_NAME,
      username: placeholder,
      email: `${placeholder}@users.invalid`,
      avatarUrl: null,
      bio: null,
    });
    expect(row?.identityProviderId).not.toBe(member.identityProviderId);

    // The teammate is untouched, and no storage work is left
    expect(await findUser(teammate.id)).toMatchObject({
      name: teammate.name,
      email: teammate.email,
    });
    expect(
      await tasksFor([teamRepository.id, personalRepository.id]),
    ).toHaveLength(0);
  });

  test("a placeholder keeps repositories in each live workspace, personal workspace included", async () => {
    const member = await insertUser();
    const team = await insertOrganization();
    const other = await insertOrganization();
    const personalWorkspace = await insertOrganization(true);
    const storage = fakeStorage();

    const repositories = [
      await insertRepository(member.id, team.id),
      await insertRepository(member.id, other.id),
      await insertRepository(member.id, personalWorkspace.id),
    ];
    for (const { slug } of repositories)
      storage.paths.add(`${member.username}/${slug}`);

    const result = await deleteUserByIdentity(
      db,
      member.identityProviderId,
      storage.deps,
    );

    // The personal workspace's content goes with organization.deleted, not
    // here
    expect(result).toMatchObject({
      repositoriesDeleted: 0,
      workspaceRepositoriesKept: 3,
    });
    const placeholder = await placeholderOf(member.id);
    for (const repository of repositories) {
      expect(await repositoryExists(repository.id)).toBe(true);
      expect(storage.paths.has(`${placeholder}/${repository.slug}`)).toBe(true);
    }
  });

  test("an email used as the username is not kept anywhere", async () => {
    const email = `${suffix()}@example.com`;
    const member = await insertUser(email);
    const team = await insertOrganization();
    const repository = await insertRepository(member.id, team.id);
    const storage = fakeStorage();
    storage.paths.add(`${email}/${repository.slug}`);

    await deleteUserByIdentity(db, member.identityProviderId, storage.deps);

    const placeholder = await placeholderOf(member.id);
    expect(placeholder).toMatch(PLACEHOLDER);
    expect([...storage.paths]).toEqual([`${placeholder}/${repository.slug}`]);
    expect(
      await countRows("repository_redirect", "owner_username", email),
    ).toBe(0);
    expect(
      await countRows("repository_storage_task", "storage_owner", email),
    ).toBe(0);
  });

  test("a new account taking the freed handle wins over the redirect", async () => {
    const handle = `handle-${suffix()}`;
    const member = await insertUser(handle);
    const team = await insertOrganization();
    const repository = await insertRepository(member.id, team.id);
    const storage = fakeStorage({ move: 1 });
    storage.paths.add(`${handle}/${repository.slug}`);

    // The move fails at first, so the old path still holds storage
    const result = await deleteUserByIdentity(
      db,
      member.identityProviderId,
      storage.deps,
    );
    expect(result).toMatchObject({ storageDone: 0, storagePending: 1 });

    // The handle is free at once
    const newcomer = await insertUser(handle);
    const create = () =>
      createRepository({
        observer: { id: newcomer.id },
        organizations: [],
        claimsSource: "identity",
        input: { name: repository.slug, slug: repository.slug },
        db,
        initStorage: async (owner, slug) => {
          storage.paths.add(`${owner}/${slug}`);
          return true;
        },
      });

    // Until the old storage has moved, the path is refused, so the new
    // repository cannot inherit its history
    expect((await create()).error).toContain("not available yet");

    await makeDue(repository.id);
    await sweepRepositoryStorageTasks(db, storage.deps);
    expect(await tasksFor([repository.id])).toHaveLength(0);

    // Then the newcomer's own repository takes the path, and the redirect
    // no longer applies
    const created = await create();
    expect(created.error).toBeNull();
    expect(
      await resolveRepositoryRedirect(handle, repository.slug, db),
    ).toBeNull();
    expect(
      await countRows("repository_redirect", "owner_username", handle),
    ).toBe(0);
  });

  test("a move that fails is finished by the sweep, backing off and reporting when stuck", async () => {
    const member = await insertUser();
    const team = await insertOrganization();
    const repository = await insertRepository(member.id, team.id);
    const storage = fakeStorage({ move: STUCK_TASK_ATTEMPTS });
    storage.paths.add(`${member.username}/${repository.slug}`);

    await deleteUserByIdentity(db, member.identityProviderId, storage.deps);
    const [task] = await tasksFor([repository.id]);
    expect(task).toMatchObject({ kind: "move", attempts: 1 });

    // Within its retry wait the task is left alone
    await sweepRepositoryStorageTasks(db, storage.deps);
    expect((await tasksFor([repository.id]))[0]?.attempts).toBe(1);

    const errors: string[] = [];
    const original = console.error;
    console.error = (line: unknown) => errors.push(String(line));
    try {
      for (let attempt = 2; attempt <= STUCK_TASK_ATTEMPTS; attempt++) {
        await makeDue(repository.id);
        await sweepRepositoryStorageTasks(db, storage.deps);
      }
    } finally {
      console.error = original;
    }
    expect(
      errors.some((line) => line.includes('"type":"storage_task_stuck"')),
    ).toBe(true);

    await makeDue(repository.id);
    await sweepRepositoryStorageTasks(db, storage.deps);
    expect(await tasksFor([repository.id])).toHaveLength(0);
    expect([...storage.paths]).toEqual([
      `${await placeholderOf(member.id)}/${repository.slug}`,
    ]);
  });

  test("a second delivery changes nothing, and removes an account re-created in between", async () => {
    const member = await insertUser();
    const team = await insertOrganization();
    await insertRepository(member.id, team.id);
    const storage = fakeStorage();

    await deleteUserByIdentity(db, member.identityProviderId, storage.deps);
    const after = await findUser(member.id);

    const again = await deleteUserByIdentity(
      db,
      member.identityProviderId,
      storage.deps,
    );
    expect(again).toMatchObject({ deleted: 0 });
    expect(await findUser(member.id)).toEqual(after);

    // A sign-in that was still valid re-creates a row for the identity
    const [recreated] = await db
      .insert(schema.userTable)
      .values({
        identityProviderId: member.identityProviderId,
        name: member.name,
        username: member.username,
        email: member.email,
      })
      .returning();
    await insertRepository(recreated?.id as string, null);

    const third = await deleteUserByIdentity(
      db,
      member.identityProviderId,
      storage.deps,
    );
    expect(third).toMatchObject({ deleted: 1, repositoriesDeleted: 1 });
    expect(await findUser(recreated?.id as string)).toMatchObject({
      name: DELETED_USER_NAME,
      username: expect.stringMatching(PLACEHOLDER),
    });
    // The first placeholder is untouched
    expect(await findUser(member.id)).toEqual(after);
    const rows = await db
      .select()
      .from(schema.userTable)
      .where(
        and(eq(schema.userTable.identityProviderId, member.identityProviderId)),
      );
    expect(rows).toHaveLength(0);
  });

  test("redirects an email username left from earlier moves go with the account", async () => {
    const email = `${suffix()}@example.com`;
    const member = await insertUser(email);
    const team = await insertOrganization();
    const repository = await insertRepository(member.id, team.id);
    // As a transfer out of the email path would have left it
    await db.insert(schema.repositoryRedirectTable).values({
      ownerUsername: email,
      slug: `old-${suffix()}`,
      organizationId: team.id,
      repositoryId: repository.id,
    });

    await deleteUserByIdentity(
      db,
      member.identityProviderId,
      fakeStorage().deps,
    );

    expect(
      await countRows("repository_redirect", "owner_username", email),
    ).toBe(0);
  });

  test("a repository created while the account is being deleted is refused", async () => {
    const member = await insertUser();
    // A request that resolved the person just before the deletion
    const observer = { id: member.id };

    await deleteUserByIdentity(
      db,
      member.identityProviderId,
      fakeStorage().deps,
    );

    const slug = `late-${suffix()}`;
    const created = await createRepository({
      observer,
      organizations: [],
      claimsSource: "identity",
      input: { name: slug, slug },
      db,
      initStorage: async () => true,
    });

    expect(created.error).toBe("Unauthorized");
    expect(await countRows("repository", "owner_id", member.id)).toBe(0);
  });

  describe("username changes", () => {
    test("a new handle moves the account's storage and keeps the old paths", async () => {
      const oldHandle = `old-${suffix()}`;
      const newHandle = `new-${suffix()}`;
      const member = await insertUser(oldHandle);
      const team = await insertOrganization();
      const repository = await insertRepository(member.id, team.id);
      const storage = fakeStorage();
      storage.paths.add(`${oldHandle}/${repository.slug}`);

      const username = await changeUsername(
        db,
        member.id,
        newHandle,
        member.identityProviderId,
        storage.deps,
      );

      expect(username).toBe(newHandle);
      expect((await findUser(member.id))?.username).toBe(newHandle);
      expect([...storage.paths]).toEqual([`${newHandle}/${repository.slug}`]);
      expect(
        await resolveRepositoryRedirect(oldHandle, repository.slug, db),
      ).toMatchObject({ owner: newHandle, repo: repository.slug });
      expect(await tasksFor([repository.id])).toHaveLength(0);
    });

    test("a taken handle gets a suffix, which later sign-ins keep", async () => {
      const handle = `taken-${suffix()}`;
      await insertUser(handle);
      const member = await insertUser(`was-${suffix()}`);
      const storage = fakeStorage();

      const first = await changeUsername(
        db,
        member.id,
        handle,
        member.identityProviderId,
        storage.deps,
      );
      expect(first).toBe(`${handle}-${member.identityProviderId.slice(0, 8)}`);

      // The handle's holder leaves it; the suffixed username stays put
      await db
        .update(schema.userTable)
        .set({ username: `gone-${suffix()}` })
        .where(eq(schema.userTable.username, handle));
      const again = await changeUsername(
        db,
        member.id,
        handle,
        member.identityProviderId,
        storage.deps,
      );
      expect(again).toBe(first);
      expect((await findUser(member.id))?.username).toBe(first as string);
    });

    test("a handle that is not one safe path segment is not taken", async () => {
      const original = `safe-${suffix()}`;
      const member = await insertUser(original);

      for (const handle of ["..", "a/b", ".arbor-hooks"]) {
        await changeUsername(
          db,
          member.id,
          handle,
          member.identityProviderId,
          fakeStorage().deps,
        );
        expect((await findUser(member.id))?.username).toBe(original);
      }
    });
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
        fakeStorage().deps,
      ).then(
        () => null,
        (err: unknown) => err as { cause?: { message?: string } },
      );

      // Drizzle wraps the driver error, so the policy message is on the cause
      expect(failure?.cause?.message).toMatch(/row-level security/);

      expect(await repositoryExists(personal.id)).toBe(true);
      expect((await findUser(user.id))?.email).toBe(user.email);
    });
  });
});
