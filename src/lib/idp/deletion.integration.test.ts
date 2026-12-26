import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { sql as pgSql } from "postgraphile/pg-sql2";

import * as schema from "lib/db/schema";
import {
  resolveRepositoryRedirect,
  resolveRepositorySummary,
} from "lib/git/gitAccess";
import { repositoryVisibleTo } from "lib/graphql/plugins/authorization/RepositoryRead.plugin";
import { findActiveProductGrant } from "lib/productGrant/grantAccess";
import { createRepository } from "lib/repository/createRepository";
import {
  dropIfPurged,
  isOrganizationPurged,
} from "lib/repository/purgedOrganization";
import { ensureOrganization } from "lib/repository/transferWorkspaceRepository";
import {
  applyBackfill,
  planBackfill,
  probeIdentityProvider,
} from "./backfillDeletedWorkspaces";
import {
  DELETED_USER_NAME,
  deleteUserByIdentity,
  deleteWorkspaceForOrganization,
  sweepPurgedWorkspaces,
} from "./deletion";
import {
  STUCK_TASK_ATTEMPTS,
  sweepRepositoryStorageTasks,
} from "./storageTasks";

import type { OrganizationClaim } from "@omnidotdev/providers";
import type { OrganizationPresence } from "./backfillDeletedWorkspaces";
import type { StorageTaskDeps } from "./storageTasks";

/**
 * Identity provider deletions against a real, migrated Postgres. A deleted
 * workspace goes with everything in it: rows by cascading foreign keys, then
 * git storage and search documents, and its id is recorded so a stale claim
 * cannot bring it back. A workspace only marked deleted (before the purge) is
 * unreadable on every path. A deleted member's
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
const fakeStorage = (
  failures: { move?: number; purge?: number } = {},
  hooks: { beforeMove?: () => Promise<void> } = {},
) => {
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
      await hooks.beforeMove?.();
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
    storageExists: async (owner, slug) => paths.has(`${owner}/${slug}`),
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

/** Mark a workspace deleted the way the old `organization.deleted` did */
const markDeleted = (organizationId: string) =>
  db
    .update(schema.organizationTable)
    .set({ deletedAt: new Date(), deletionReason: "IDP organization deleted" })
    .where(eq(schema.organizationTable.id, organizationId));

describe.skipIf(!DATABASE_URL)("identity provider deletions", () => {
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

  describe("workspace deletion", () => {
    test("deletes the workspace, everything in it, and its git storage", async () => {
      const member = await insertUser();
      const outsider = await insertUser();
      const organization = await insertOrganization();
      const kept = await insertOrganization();
      const storage = fakeStorage();

      const repository = await insertRepository(member.id, organization.id);
      const second = await insertRepository(member.id, organization.id);
      const keptRepository = await insertRepository(member.id, kept.id);
      const personal = await insertRepository(member.id, null);
      for (const { slug } of [repository, second, keptRepository, personal])
        storage.paths.add(`${member.username}/${slug}`);

      const [pullRequest] = await db
        .insert(schema.pullRequestTable)
        .values({
          number: 1,
          repositoryId: repository.id,
          authorId: outsider.id,
          title: "Change",
          sourceBranch: "feature",
          targetBranch: "master",
        })
        .returning();
      await db.insert(schema.pullRequestCommentTable).values({
        pullRequestId: pullRequest?.id as string,
        authorId: outsider.id,
        body: "Looks good",
      });
      await db.insert(schema.repositoryCollaboratorTable).values({
        repositoryId: repository.id,
        userId: outsider.id,
      });
      await db.insert(schema.productRepositoryGrantTable).values({
        repositoryId: repository.id,
        serviceUserId: outsider.id,
        refPatterns: ["refs/heads/product/*"],
      });
      await db.insert(schema.organizationMemberTable).values([
        {
          userId: member.id,
          organizationId: organization.id,
          roles: ["owner"],
        },
        { userId: member.id, organizationId: kept.id, roles: ["owner"] },
      ]);
      const [agent] = await db
        .insert(schema.agentTable)
        .values({
          ownerId: member.id,
          organizationId: organization.id,
          name: "Agent",
          slug: `agent-${suffix()}`,
        })
        .returning();
      const project = await insertProject(member.id, organization.id);
      const [topic] = await db
        .insert(schema.topicTable)
        .values({
          ownerId: member.id,
          organizationId: organization.id,
          title: "Topic",
        })
        .returning();
      const [token] = await db
        .insert(schema.personalAccessTokenTable)
        .values({
          userId: member.id,
          name: "Build read",
          tokenHash: randomUUID(),
          tokenPrefix: "arb_",
          permission: "read",
          boundOrganizationId: organization.id,
        })
        .returning();
      await db.insert(schema.repositoryRedirectTable).values({
        ownerUsername: member.username,
        slug: `old-${suffix()}`,
        organizationId: organization.id,
        repositoryId: repository.id,
      });

      const result = await deleteWorkspaceForOrganization(
        db,
        organization.idpOrganizationId,
        storage.deps,
      );

      expect(result).toEqual({
        deleted: 1,
        repositoriesDeleted: 2,
        storageDone: 2,
        storagePending: 0,
      });
      expect(storage.paths.has(`${member.username}/${repository.slug}`)).toBe(
        false,
      );
      expect(storage.paths.has(`${member.username}/${second.slug}`)).toBe(
        false,
      );
      expect(storage.unindexed.sort()).toEqual(
        [repository.id, second.id].sort(),
      );

      for (const [table, column, id] of [
        ["organization", "id", organization.id],
        ["repository", "id", repository.id],
        ["repository", "id", second.id],
        ["pull_request", "id", pullRequest?.id],
        ["pull_request_comment", "pull_request_id", pullRequest?.id],
        ["repository_collaborator", "repository_id", repository.id],
        ["product_repository_grant", "repository_id", repository.id],
        ["repository_redirect", "repository_id", repository.id],
        ["organization_member", "organization_id", organization.id],
        ["agent", "id", agent?.id],
        ["project", "id", project.id],
        ["topic", "id", topic?.id],
        ["personal_access_token", "id", token?.id],
      ] as const)
        expect({
          table,
          count: await countRows(table, column, id as string),
        }).toEqual({ table, count: 0 });

      // Nothing outside the workspace is touched
      expect(await repositoryExists(keptRepository.id)).toBe(true);
      expect(await repositoryExists(personal.id)).toBe(true);
      expect(await countRows("organization", "id", kept.id)).toBe(1);
      expect(await findUser(member.id)).toMatchObject({ email: member.email });
      expect(
        storage.paths.has(`${member.username}/${keptRepository.slug}`),
      ).toBe(true);

      // Every task finished, and the deletion is recorded for good
      expect(await tasksFor([repository.id, second.id])).toHaveLength(0);
      expect(
        await isOrganizationPurged(db, organization.idpOrganizationId),
      ).toBe(true);
    });

    test("is idempotent", async () => {
      const member = await insertUser();
      const organization = await insertOrganization();
      await insertRepository(member.id, organization.id);

      const first = await deleteWorkspaceForOrganization(
        db,
        organization.idpOrganizationId,
        fakeStorage().deps,
      );
      const second = await deleteWorkspaceForOrganization(
        db,
        organization.idpOrganizationId,
        fakeStorage().deps,
      );

      expect(first.deleted).toBe(1);
      expect(second).toEqual({
        deleted: 0,
        repositoriesDeleted: 0,
        storageDone: 0,
        storagePending: 0,
      });
    });

    test("a placeholder's repository in another live workspace stays", async () => {
      const member = await insertUser();
      const gone = await insertOrganization();
      const live = await insertOrganization();
      const storage = fakeStorage();
      const goneRepository = await insertRepository(member.id, gone.id);
      const liveRepository = await insertRepository(member.id, live.id);
      for (const { slug } of [goneRepository, liveRepository])
        storage.paths.add(`${member.username}/${slug}`);

      await deleteUserByIdentity(db, member.identityProviderId, storage.deps);
      const placeholder = await placeholderOf(member.id);

      await deleteWorkspaceForOrganization(
        db,
        gone.idpOrganizationId,
        storage.deps,
      );

      expect(await repositoryExists(goneRepository.id)).toBe(false);
      expect(await repositoryExists(liveRepository.id)).toBe(true);
      expect([...storage.paths]).toEqual([
        `${placeholder}/${liveRepository.slug}`,
      ]);
      // The placeholder row stays, it still owns the live repository
      expect(await findUser(member.id)).toMatchObject({
        name: DELETED_USER_NAME,
        username: placeholder,
      });
    });

    test("a pending move is dropped, and storage at either path goes", async () => {
      const member = await insertUser();
      const organization = await insertOrganization();
      const repository = await insertRepository(member.id, organization.id);
      const storage = fakeStorage({ move: 1 });
      storage.paths.add(`${member.username}/${repository.slug}`);

      // The account goes first and its storage move fails
      await deleteUserByIdentity(db, member.identityProviderId, storage.deps);
      expect(await tasksFor([repository.id])).toMatchObject([{ kind: "move" }]);

      await deleteWorkspaceForOrganization(
        db,
        organization.idpOrganizationId,
        storage.deps,
      );

      expect(storage.paths.size).toBe(0);
      expect(await tasksFor([repository.id])).toHaveLength(0);
    });

    test("a storage removal that fails is finished by the sweep", async () => {
      const member = await insertUser();
      const organization = await insertOrganization();
      const repository = await insertRepository(member.id, organization.id);
      const storage = fakeStorage({ purge: 1 });
      storage.paths.add(`${member.username}/${repository.slug}`);

      const result = await deleteWorkspaceForOrganization(
        db,
        organization.idpOrganizationId,
        storage.deps,
      );

      // The rows are gone either way; the storage is left for the sweep
      expect(result).toMatchObject({
        deleted: 1,
        storageDone: 0,
        storagePending: 1,
      });
      expect(await tasksFor([repository.id])).toMatchObject([
        {
          kind: "purge",
          storageOwner: member.username,
          slug: repository.slug,
          attempts: 1,
        },
      ]);

      // Until it is done, the path cannot be taken by a new repository
      const create = await createRepository({
        observer: { id: member.id },
        organizations: [],
        claimsSource: "identity",
        input: { name: repository.slug, slug: repository.slug },
        db,
        initStorage: async () => true,
      });
      expect(create.error).toContain("not available yet");

      await makeDue(repository.id);
      await sweepRepositoryStorageTasks(db, storage.deps);

      expect(storage.paths.size).toBe(0);
      expect(storage.unindexed).toContain(repository.id);
      expect(await tasksFor([repository.id])).toHaveLength(0);
    });

    test("storage a new repository has taken over is left in place", async () => {
      const member = await insertUser();
      const organization = await insertOrganization();
      const repository = await insertRepository(member.id, organization.id);
      const storage = fakeStorage({ purge: 1 });
      storage.paths.add(`${member.username}/${repository.slug}`);

      await deleteWorkspaceForOrganization(
        db,
        organization.idpOrganizationId,
        storage.deps,
      );

      // A repository at the same path appears before the retry (written
      // directly, as only the path check guards it)
      await insertRepository(member.id, null, repository.slug);
      await makeDue(repository.id);
      await sweepRepositoryStorageTasks(db, storage.deps);

      expect(storage.paths.has(`${member.username}/${repository.slug}`)).toBe(
        true,
      );
      // The deleted repository's search documents still go
      expect(storage.unindexed).toContain(repository.id);
      expect(await tasksFor([repository.id])).toHaveLength(0);
    });

    test("a stale claim does not bring a purged workspace back", async () => {
      const organization = await insertOrganization();
      await deleteWorkspaceForOrganization(
        db,
        organization.idpOrganizationId,
        fakeStorage().deps,
      );

      const claim: OrganizationClaim = {
        id: organization.idpOrganizationId,
        name: "Gone",
        slug: "gone",
        type: "team",
        roles: ["owner"],
        teams: [],
      };
      expect(await ensureOrganization(db, claim)).toBeNull();
      expect(
        await countRows(
          "organization",
          "idp_organization_id",
          organization.idpOrganizationId,
        ),
      ).toBe(0);

      // A row written in the window before the purge committed is undone
      const [raced] = await db
        .insert(schema.organizationTable)
        .values({ idpOrganizationId: organization.idpOrganizationId })
        .returning({ id: schema.organizationTable.id });
      expect(
        await dropIfPurged(
          db,
          organization.idpOrganizationId,
          raced as {
            id: string;
          },
        ),
      ).toBeNull();
      expect(
        await countRows(
          "organization",
          "idp_organization_id",
          organization.idpOrganizationId,
        ),
      ).toBe(0);
    });
  });

  describe("the sweep's purge pass", () => {
    test("purges a workspace whose rows outlived its tombstone, storage included", async () => {
      const member = await insertUser();
      const organization = await insertOrganization();
      const repository = await insertRepository(member.id, organization.id);
      const storage = fakeStorage();
      storage.paths.add(`${member.username}/${repository.slug}`);
      // As a deletion leaves it when its transaction fails after the
      // tombstone committed and its retries run out, or a creation that
      // missed the tombstone
      await db
        .insert(schema.purgedOrganizationTable)
        .values({ idpOrganizationId: organization.idpOrganizationId });
      const live = await insertOrganization();

      expect(
        await sweepPurgedWorkspaces(db, storage.deps),
      ).toBeGreaterThanOrEqual(1);
      expect(await countRows("organization", "id", organization.id)).toBe(0);
      expect(await repositoryExists(repository.id)).toBe(false);
      expect(await tasksFor([repository.id])).toMatchObject([
        { kind: "purge" },
      ]);
      // Only tombstoned workspaces go
      expect(await countRows("organization", "id", live.id)).toBe(1);

      await sweepRepositoryStorageTasks(db, storage.deps);
      expect(storage.paths.size).toBe(0);
      expect(await tasksFor([repository.id])).toHaveLength(0);

      // Nothing is left for the next pass
      expect(
        await countRows(
          "organization",
          "idp_organization_id",
          organization.idpOrganizationId,
        ),
      ).toBe(0);
    });
  });

  describe("a workspace only marked deleted", () => {
    const PROBE_ROLE = `arbor_deleted_probe_${suffix()}`;

    beforeAll(async () => {
      if (!pool) return;
      await pool.query(`create role ${PROBE_ROLE} nologin`);
      await pool.query(`grant usage on schema public to ${PROBE_ROLE}`);
      await pool.query(
        `grant select on all tables in schema public to ${PROBE_ROLE}`,
      );
    });

    afterAll(async () => {
      if (!pool) return;
      await pool.query(`drop owned by ${PROBE_ROLE}`);
      await pool.query(`drop role ${PROBE_ROLE}`);
    });

    /** Repository ids a query returns as the constrained role, as `userId` */
    const asProbe = async (
      userId: string,
      text: string,
      values: unknown[] = [],
    ) => {
      const client = await (pool as Pool).connect();
      try {
        await client.query("begin");
        await client.query(`set local role ${PROBE_ROLE}`);
        await client.query("select set_config('app.user_id', $1, true)", [
          userId,
        ]);
        const { rows } = await client.query(text, values);
        return rows.map((row) => row.id as string);
      } finally {
        await client.query("rollback");
        client.release();
      }
    };

    test("is unreadable over git, GraphQL and row-level security, public or not", async () => {
      const member = await insertUser();
      const product = await insertUser();
      const deleted = await insertOrganization();
      const live = await insertOrganization();

      const gone = await insertRepository(member.id, deleted.id);
      const shown = await insertRepository(member.id, live.id);
      await db.insert(schema.repositoryCollaboratorTable).values({
        repositoryId: gone.id,
        userId: member.id,
      });
      await db.insert(schema.productRepositoryGrantTable).values([
        {
          repositoryId: gone.id,
          serviceUserId: product.id,
          refPatterns: ["refs/heads/product/*"],
        },
        {
          repositoryId: shown.id,
          serviceUserId: product.id,
          refPatterns: ["refs/heads/product/*"],
        },
      ]);
      // As the old organization.deleted left it
      await markDeleted(deleted.id);

      // Git transport: the path no longer resolves
      expect(
        await resolveRepositorySummary(member.username, gone.slug, db),
      ).toBeNull();
      expect(
        await resolveRepositorySummary(member.username, shown.slug, db),
      ).not.toBeNull();

      // Product grants no longer apply
      expect(await findActiveProductGrant(db, gone.id, product.id)).toBeNull();
      expect(
        await findActiveProductGrant(db, shown.id, product.id),
      ).not.toBeNull();

      // GraphQL's read predicate and row-level security, both under the
      // constrained role, for an anonymous caller and for a collaborator
      const { text, values } = pgSql.compile(
        pgSql`select r.id from repository r where ${repositoryVisibleTo(pgSql`r`, pgSql.fragment`nullif(current_setting('app.user_id', true), '')::uuid`)}`,
      );
      for (const userId of ["", member.id]) {
        const graphql = await asProbe(userId, text, values as unknown[]);
        expect(graphql).not.toContain(gone.id);
        expect(graphql).toContain(shown.id);

        const rls = await asProbe(userId, "select id from repository");
        expect(rls).not.toContain(gone.id);
        expect(rls).toContain(shown.id);
      }
    });

    test("the backfill purges only what the event marked and the identity provider confirms gone", async () => {
      const member = await insertUser();
      const gone = await insertOrganization();
      const exists = await insertOrganization();
      const unknown = await insertOrganization();
      const otherReason = await insertOrganization();
      const repositories = new Map<string, string>();
      for (const organization of [gone, exists, unknown, otherReason]) {
        const repository = await insertRepository(member.id, organization.id);
        repositories.set(organization.id, repository.id);
        await markDeleted(organization.id);
      }
      await db
        .update(schema.organizationTable)
        .set({ deletionReason: "orphaned" })
        .where(eq(schema.organizationTable.id, otherReason.id));

      const checked: string[] = [];
      const presence = new Map<string, OrganizationPresence>([
        [gone.idpOrganizationId, "gone"],
        [exists.idpOrganizationId, "exists"],
      ]);
      const plan = await planBackfill(db, async (id) => {
        checked.push(id);
        return presence.get(id) ?? "unknown";
      });
      const planned = (organization: { idpOrganizationId: string }) =>
        plan.find(
          (c) => c.idpOrganizationId === organization.idpOrganizationId,
        );

      expect(planned(gone)).toEqual({
        idpOrganizationId: gone.idpOrganizationId,
        repositories: 1,
        action: "purge",
      });
      expect(planned(exists)).toMatchObject({
        action: "skip",
        reason: "exists_in_idp",
      });
      expect(planned(unknown)).toMatchObject({
        action: "skip",
        reason: "idp_unknown",
      });
      expect(planned(otherReason)).toMatchObject({
        action: "skip",
        reason: "other_deletion_reason",
      });
      // A workspace marked for another reason is never even asked about
      expect(checked).not.toContain(otherReason.idpOrganizationId);

      const storage = fakeStorage();
      const result = await applyBackfill(
        db,
        plan.filter((c) =>
          [gone, exists, unknown, otherReason].some(
            (o) => o.idpOrganizationId === c.idpOrganizationId,
          ),
        ),
        storage.deps,
      );

      // Rows go at once; storage and search are queued for the sweep
      expect(result).toEqual({
        purged: 1,
        repositoriesDeleted: 1,
        storagePending: 1,
      });
      expect(storage.unindexed).toHaveLength(0);
      await sweepRepositoryStorageTasks(db, storage.deps);
      expect(storage.unindexed).toContain(repositories.get(gone.id) as string);
      expect(
        await tasksFor([repositories.get(gone.id) as string]),
      ).toHaveLength(0);
      expect(await countRows("organization", "id", gone.id)).toBe(0);
      expect(await repositoryExists(repositories.get(gone.id) as string)).toBe(
        false,
      );
      for (const organization of [exists, unknown, otherReason]) {
        expect(await countRows("organization", "id", organization.id)).toBe(1);
        expect(
          await repositoryExists(repositories.get(organization.id) as string),
        ).toBe(true);
      }
    });

    test("the backfill trusts the identity provider only once a live workspace checks out", async () => {
      await insertOrganization();
      expect(await probeIdentityProvider(db, async () => "exists")).toBe(true);
      // A misconfigured host answers "gone" or nothing useful for everything
      expect(await probeIdentityProvider(db, async () => "gone")).toBe(false);
      expect(await probeIdentityProvider(db, async () => "unknown")).toBe(
        false,
      );
    });

    test("the probe accepts any one of a few live workspaces that checks out", async () => {
      const known = await insertOrganization();
      // A newer workspace the identity provider does not have
      await insertOrganization();
      const check = async (idpOrganizationId: string) =>
        idpOrganizationId === known.idpOrganizationId ? "exists" : "gone";

      expect(await probeIdentityProvider(db, check)).toBe(true);
    });

    test("the backfill purges nothing a stale plan names", async () => {
      const member = await insertUser();
      const organization = await insertOrganization();
      const repository = await insertRepository(member.id, organization.id);
      await markDeleted(organization.id);

      const plan = await planBackfill(db, async () => "gone");
      // Restored between the dry run and the apply
      await db
        .update(schema.organizationTable)
        .set({ deletedAt: null, deletionReason: null })
        .where(eq(schema.organizationTable.id, organization.id));

      const result = await applyBackfill(
        db,
        plan.filter(
          (c) => c.idpOrganizationId === organization.idpOrganizationId,
        ),
        fakeStorage().deps,
      );

      expect(result.purged).toBe(0);
      expect(await repositoryExists(repository.id)).toBe(true);
    });

    test("a role granted through default privileges, as in production, can read the view", async () => {
      // A fresh database where the role's grants come only from default
      // privileges set before the migrations ran, as the GraphQL role's do
      // (src/scripts/db/bootstrapGraphqlRole.ts)
      const name = `arbor_defaults_${suffix().replaceAll("-", "")}`;
      const role = `arbor_defaults_role_${suffix().replaceAll("-", "")}`;
      await (pool as Pool).query(`create database ${name}`);
      await (pool as Pool).query(`create role ${role} nologin`);
      const url = new URL(DATABASE_URL as string);
      url.pathname = `/${name}`;
      const fresh = new Pool({ connectionString: url.toString(), max: 2 });
      fresh.on("error", () => undefined);

      try {
        await fresh.query(`grant usage on schema public to ${role}`);
        await fresh.query(
          `alter default privileges in schema public grant select, insert, update, delete on tables to ${role}`,
        );
        const freshDb = drizzle({
          client: fresh,
          schema,
          casing: "snake_case",
        });
        await migrate(freshDb, { migrationsFolder: "src/generated/drizzle" });

        const owner = (
          await fresh.query(
            "insert into \"user\" (identity_provider_id, name, username, email) values ($1, 'U', $2, $3) returning id",
            [randomUUID(), `u-${suffix()}`, `${suffix()}@example.com`],
          )
        ).rows[0].id as string;
        const [deletedOrg, liveOrg] = (
          await fresh.query(
            "insert into organization (idp_organization_id, deleted_at) values ($1, now()), ($2, null) returning id",
            [`idp-${suffix()}`, `idp-${suffix()}`],
          )
        ).rows.map((row) => row.id as string);
        const repos = (
          await fresh.query(
            "insert into repository (owner_id, organization_id, name, slug, visibility) values ($1, $2, 'a', $4, 'public'), ($1, $3, 'b', $5, 'public') returning id, organization_id",
            [owner, deletedOrg, liveOrg, `a-${suffix()}`, `b-${suffix()}`],
          )
        ).rows as { id: string; organization_id: string }[];

        const client = await fresh.connect();
        try {
          await client.query("begin");
          await client.query(`set local role ${role}`);
          const { rows } = await client.query("select id from repository");
          const seen = rows.map((row) => row.id as string);
          const idIn = (organizationId: string | undefined) =>
            String(repos.find((r) => r.organization_id === organizationId)?.id);
          expect(seen).toContain(idIn(liveOrg));
          expect(seen).not.toContain(idIn(deletedOrg));
        } finally {
          await client.query("rollback");
          client.release();
        }
      } finally {
        await fresh.end();
        await (pool as Pool).query(`drop database ${name} with (force)`);
        await (pool as Pool).query(`drop role ${role}`);
      }
    });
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

  test("a deletion while a move is pending retargets it, and the storage follows", async () => {
    const first = await insertUser();
    const second = await insertUser();
    const team = await insertOrganization();
    const repository = await insertRepository(first.id, team.id);
    const storage = fakeStorage({ move: 1 });
    storage.paths.add(`${first.username}/${repository.slug}`);

    await deleteUserByIdentity(db, first.identityProviderId, storage.deps);
    const firstPlaceholder = await placeholderOf(first.id);

    // As a hand-over to another member would leave it, the move still pending
    await db
      .update(schema.repositoryTable)
      .set({ ownerId: second.id })
      .where(eq(schema.repositoryTable.id, repository.id));
    await deleteUserByIdentity(db, second.identityProviderId, storage.deps);
    const secondPlaceholder = await placeholderOf(second.id);

    expect(await tasksFor([repository.id])).toMatchObject([
      {
        kind: "move",
        storageOwner: first.username,
        targetOwner: secondPlaceholder,
        previousTargetOwner: firstPlaceholder,
        attempts: 0,
      },
    ]);

    await makeDue(repository.id);
    await sweepRepositoryStorageTasks(db, storage.deps);
    expect(await tasksFor([repository.id])).toHaveLength(0);
    expect([...storage.paths]).toEqual([
      `${secondPlaceholder}/${repository.slug}`,
    ]);
  });

  test("a move retargeted while it runs is finished from where it landed", async () => {
    const first = await insertUser();
    const second = await insertUser();
    const team = await insertOrganization();
    const repository = await insertRepository(first.id, team.id);
    let duringMove: (() => Promise<void>) | undefined;
    const storage = fakeStorage(
      { move: 1 },
      {
        beforeMove: async () => {
          const run = duringMove;
          duringMove = undefined;
          await run?.();
        },
      },
    );
    storage.paths.add(`${first.username}/${repository.slug}`);

    await deleteUserByIdentity(db, first.identityProviderId, storage.deps);
    const firstPlaceholder = await placeholderOf(first.id);

    duringMove = async () => {
      await db
        .update(schema.repositoryTable)
        .set({ ownerId: second.id })
        .where(eq(schema.repositoryTable.id, repository.id));
      await deleteUserByIdentity(db, second.identityProviderId, storage.deps);
    };
    await makeDue(repository.id);
    await sweepRepositoryStorageTasks(db, storage.deps);
    const secondPlaceholder = await placeholderOf(second.id);

    // The first move landed, and the retargeted one is left to run
    expect([...storage.paths]).toEqual([
      `${firstPlaceholder}/${repository.slug}`,
    ]);
    expect(await tasksFor([repository.id])).toMatchObject([
      {
        targetOwner: secondPlaceholder,
        previousTargetOwner: firstPlaceholder,
      },
    ]);

    await makeDue(repository.id);
    await sweepRepositoryStorageTasks(db, storage.deps);
    expect(await tasksFor([repository.id])).toHaveLength(0);
    expect([...storage.paths]).toEqual([
      `${secondPlaceholder}/${repository.slug}`,
    ]);
  });

  test("a repository deleted while its storage moves leaves no storage behind", async () => {
    const member = await insertUser();
    const team = await insertOrganization();
    const repository = await insertRepository(member.id, team.id);
    const source = `${member.username}/${repository.slug}`;
    let duringMove: (() => Promise<void>) | undefined;
    const storage = fakeStorage(
      { move: 1 },
      {
        beforeMove: async () => {
          const run = duringMove;
          duringMove = undefined;
          await run?.();
        },
      },
    );
    storage.paths.add(source);

    await deleteUserByIdentity(db, member.identityProviderId, storage.deps);
    const placeholder = await placeholderOf(member.id);

    // The copy is under way, so the storage is at neither path when the
    // repository's purge looks
    duringMove = async () => {
      storage.paths.delete(source);
      await db.insert(schema.repositoryStorageTaskTable).values({
        repositoryId: repository.id,
        kind: "purge",
        storageOwner: placeholder,
        slug: repository.slug,
      });
      await db
        .delete(schema.repositoryTable)
        .where(eq(schema.repositoryTable.id, repository.id));
      await sweepRepositoryStorageTasks(db, storage.deps);
      storage.paths.add(source);
    };
    await makeDue(repository.id);
    await sweepRepositoryStorageTasks(db, storage.deps);

    expect(
      [...storage.paths].filter((path) => path.endsWith(`/${repository.slug}`)),
    ).toEqual([]);
    expect(await tasksFor([repository.id])).toHaveLength(0);
  });

  test("a deletion waits for a repository being created, then treats it like any other", async () => {
    const member = await insertUser();
    const storage = fakeStorage();
    const slug = `racing-${suffix()}`;

    let releaseInit = () => {};
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    let initStarted = () => {};
    const started = new Promise<void>((resolve) => {
      initStarted = resolve;
    });

    const creating = createRepository({
      observer: { id: member.id },
      organizations: [],
      claimsSource: "identity",
      input: { name: slug, slug },
      db,
      initStorage: async (owner, repositorySlug) => {
        initStarted();
        await initGate;
        storage.paths.add(`${owner}/${repositorySlug}`);
        return true;
      },
    });
    await started;

    let deletionFinished = false;
    const deleting = deleteUserByIdentity(
      db,
      member.identityProviderId,
      storage.deps,
    ).then((result) => {
      deletionFinished = true;
      return result;
    });

    // The creation holds the account's row, so the deletion waits for it
    await Bun.sleep(300);
    expect(deletionFinished).toBe(false);

    releaseInit();
    const created = await creating;
    expect(created.error).toBeNull();

    expect(await deleting).toMatchObject({
      deleted: 1,
      repositoriesDeleted: 1,
    });
    expect(await repositoryExists(created.rowId as string)).toBe(false);
    expect(
      [...storage.paths].filter((path) => path.endsWith(`/${slug}`)),
    ).toEqual([]);
  });

  test("a placeholder whose path is not clear is never used", async () => {
    const member = await insertUser();
    const team = await insertOrganization();
    const repository = await insertRepository(member.id, team.id);
    const storage = fakeStorage();
    storage.paths.add(`${member.username}/${repository.slug}`);
    // Every placeholder path already holds storage
    const deps: StorageTaskDeps = {
      ...storage.deps,
      storageExists: async () => true,
    };

    await expect(
      deleteUserByIdentity(db, member.identityProviderId, deps),
    ).rejects.toThrow();

    // Nothing changed, so the delivery's retry starts over
    expect(await findUser(member.id)).toMatchObject({
      username: member.username,
    });
    expect(await tasksFor([repository.id])).toHaveLength(0);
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
