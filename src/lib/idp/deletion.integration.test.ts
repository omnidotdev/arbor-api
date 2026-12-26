import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { sql as pgSql } from "postgraphile/pg-sql2";

import * as schema from "lib/db/schema";
import { resolveRepositorySummary } from "lib/git/gitAccess";
import { repositoryVisibleTo } from "lib/graphql/plugins/authorization/RepositoryRead.plugin";
import { findActiveProductGrant } from "lib/productGrant/grantAccess";
import {
  DELETED_USER_NAME,
  deleteUserByIdentity,
  deleteWorkspaceForOrganization,
  sweepRepositoryStoragePurges,
} from "./deletion";

import type { StoragePurgeDeps } from "./deletion";

/**
 * Identity provider deletions against a real, migrated Postgres. A deleted
 * workspace goes with everything in it, rows by cascading foreign keys and git
 * storage and search documents after commit, with a removal that fails left
 * for the sweep. A deleted member's workspace repositories and projects stay
 * with their workspace, and only what was theirs alone goes. A workspace only
 * marked deleted (before the purge) is unreadable on every path.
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

/** Storage seam that records what it was asked to remove */
const recordingDeps = (
  failures: { storage?: number } = {},
): StoragePurgeDeps & { purged: string[]; unindexed: string[] } => {
  let storageFailures = failures.storage ?? 0;
  const purged: string[] = [];
  const unindexed: string[] = [];

  return {
    purged,
    unindexed,
    purgeStorage: async (owner, slug) => {
      if (storageFailures > 0) {
        storageFailures--;
        throw new Error(`storage unavailable for ${owner}/${slug}`);
      }
      purged.push(`${owner}/${slug}`);
    },
    unindex: async (repositoryId) => {
      unindexed.push(repositoryId);
    },
  };
};

const purgeRecords = (repositoryIds: string[]) =>
  db
    .select()
    .from(schema.repositoryStoragePurgeTable)
    .where(
      inArray(schema.repositoryStoragePurgeTable.repositoryId, repositoryIds),
    );

/** Let a recorded removal's lease run out, so the sweep picks it up */
const expireLease = (repositoryId: string) =>
  db
    .update(schema.repositoryStoragePurgeTable)
    .set({
      lastAttemptAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    })
    .where(eq(schema.repositoryStoragePurgeTable.repositoryId, repositoryId));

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

const repositoryExists = async (id: string) =>
  (
    await db
      .select({ id: schema.repositoryTable.id })
      .from(schema.repositoryTable)
      .where(eq(schema.repositoryTable.id, id))
  ).length === 1;

describe.skipIf(!DATABASE_URL)("identity provider deletions", () => {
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

    const deps = recordingDeps();
    const result = await deleteUserByIdentity(
      db,
      member.identityProviderId,
      deps,
    );

    expect(result).toEqual({
      deleted: 1,
      repositoriesDeleted: 1,
      storagePurged: 1,
      storagePending: 0,
      workspaceRepositoriesKept: 1,
    });
    // Only the personal repository's storage goes
    expect(deps.purged).toEqual([
      `${member.username}/${personalRepository.slug}`,
    ]);
    expect(deps.unindexed).toEqual([personalRepository.id]);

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

    const result = await deleteUserByIdentity(
      db,
      user.identityProviderId,
      recordingDeps(),
    );

    expect(result).toEqual({
      deleted: 1,
      repositoriesDeleted: 1,
      storagePurged: 1,
      storagePending: 0,
      workspaceRepositoriesKept: 0,
    });
    expect((await findUser(user.id))?.username).toBe(`deleted-${user.id}`);
  });

  test("a second delivery changes nothing", async () => {
    const user = await insertUser();
    const team = await insertOrganization();
    await insertRepository(user.id, team.id);

    await deleteUserByIdentity(db, user.identityProviderId, recordingDeps());
    const after = await findUser(user.id);
    const again = await deleteUserByIdentity(
      db,
      user.identityProviderId,
      recordingDeps(),
    );

    expect(again).toEqual({
      deleted: 0,
      repositoriesDeleted: 0,
      storagePurged: 0,
      storagePending: 0,
      workspaceRepositoriesKept: 0,
    });
    expect(await findUser(user.id)).toEqual(after);
  });

  test("organization.deleted deletes the workspace, everything in it, and its git storage", async () => {
    const member = await insertUser();
    const outsider = await insertUser();
    const organization = await insertOrganization();
    const kept = await insertOrganization();

    const repository = await insertRepository(member.id, organization.id);
    const second = await insertRepository(member.id, organization.id);
    const keptRepository = await insertRepository(member.id, kept.id);
    const personal = await insertRepository(member.id, null);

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
      { userId: member.id, organizationId: organization.id, roles: ["owner"] },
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

    const deps = recordingDeps();
    const result = await deleteWorkspaceForOrganization(
      db,
      organization.idpOrganizationId,
      deps,
    );

    expect(result).toEqual({
      deleted: 1,
      repositoriesDeleted: 2,
      storagePurged: 2,
      storagePending: 0,
    });
    expect(deps.purged.sort()).toEqual(
      [
        `${member.username}/${repository.slug}`,
        `${member.username}/${second.slug}`,
      ].sort(),
    );
    expect(deps.unindexed.sort()).toEqual([repository.id, second.id].sort());

    const count = async (table: string, where: string, id: string) =>
      Number(
        (
          await pool?.query(
            `select count(*) from "${table}" where ${where} = $1`,
            [id],
          )
        )?.rows[0].count,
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
        count: await count(table, column, id as string),
      }).toEqual({ table, count: 0 });

    // Nothing outside the workspace is touched
    expect(await repositoryExists(keptRepository.id)).toBe(true);
    expect(await repositoryExists(personal.id)).toBe(true);
    expect(await count("organization", "id", kept.id)).toBe(1);
    expect(await findUser(member.id)).toMatchObject({ email: member.email });

    // Every removal finished, so none is left recorded
    expect(await purgeRecords([repository.id, second.id])).toHaveLength(0);
  });

  test("organization.deleted is idempotent", async () => {
    const member = await insertUser();
    const organization = await insertOrganization();
    await insertRepository(member.id, organization.id);

    const first = await deleteWorkspaceForOrganization(
      db,
      organization.idpOrganizationId,
      recordingDeps(),
    );
    const again = recordingDeps();
    const second = await deleteWorkspaceForOrganization(
      db,
      organization.idpOrganizationId,
      again,
    );

    expect(first.deleted).toBe(1);
    expect(second).toEqual({
      deleted: 0,
      repositoriesDeleted: 0,
      storagePurged: 0,
      storagePending: 0,
    });
    expect(again.purged).toHaveLength(0);
  });

  test("a deleted member's placeholder gives up its username once its workspace is gone", async () => {
    const member = await insertUser();
    const organization = await insertOrganization();
    await insertRepository(member.id, organization.id);

    await deleteUserByIdentity(db, member.identityProviderId, recordingDeps());
    expect((await findUser(member.id))?.username).toBe(member.username);

    await deleteWorkspaceForOrganization(
      db,
      organization.idpOrganizationId,
      recordingDeps(),
    );
    expect((await findUser(member.id))?.username).toBe(`deleted-${member.id}`);
  });

  test("a storage removal that fails is kept and finished by the sweep", async () => {
    const member = await insertUser();
    const organization = await insertOrganization();
    const repository = await insertRepository(member.id, organization.id);

    const result = await deleteWorkspaceForOrganization(
      db,
      organization.idpOrganizationId,
      recordingDeps({ storage: 1 }),
    );

    // The rows are gone either way; the storage is recorded for later
    expect(result).toMatchObject({
      deleted: 1,
      storagePurged: 0,
      storagePending: 1,
    });
    const [pending] = await purgeRecords([repository.id]);
    expect(pending).toMatchObject({
      storageOwner: member.username,
      slug: repository.slug,
      attempts: 1,
    });

    // Within its lease the removal is left alone
    const early = recordingDeps();
    await sweepRepositoryStoragePurges(db, early);
    expect(early.purged).not.toContain(`${member.username}/${repository.slug}`);

    // Once the lease runs out the sweep finishes it
    await expireLease(repository.id);
    const sweep = recordingDeps();
    await sweepRepositoryStoragePurges(db, sweep);

    expect(sweep.purged).toContain(`${member.username}/${repository.slug}`);
    expect(sweep.unindexed).toContain(repository.id);
    expect(await purgeRecords([repository.id])).toHaveLength(0);
  });

  test("storage a new repository has taken over is left in place", async () => {
    const member = await insertUser();
    const organization = await insertOrganization();
    const repository = await insertRepository(member.id, organization.id);

    await deleteWorkspaceForOrganization(
      db,
      organization.idpOrganizationId,
      recordingDeps({ storage: 1 }),
    );

    // A personal repository is created at the same path before the retry
    await insertRepository(member.id, null, repository.slug);
    await expireLease(repository.id);

    const sweep = recordingDeps();
    await sweepRepositoryStoragePurges(db, sweep);

    expect(sweep.purged).not.toContain(`${member.username}/${repository.slug}`);
    // The deleted repository's search document still goes
    expect(sweep.unindexed).toContain(repository.id);
    expect(await purgeRecords([repository.id])).toHaveLength(0);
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
      await db
        .update(schema.organizationTable)
        .set({ deletedAt: new Date() })
        .where(eq(schema.organizationTable.id, deleted.id));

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

      const organization = await insertOrganization();
      await insertRepository(user.id, organization.id);

      // Without the guard the private repository would be invisible to this
      // session, so the delete would skip it and still report success
      await expect(
        deleteUserByIdentity(
          constrainedDb,
          user.identityProviderId,
          recordingDeps(),
        ),
      ).rejects.toThrow();

      // The workspace is invisible to an anonymous session too
      await expect(
        deleteWorkspaceForOrganization(
          constrainedDb,
          organization.idpOrganizationId,
          recordingDeps(),
        ),
      ).rejects.toThrow();

      expect(await repositoryExists(personal.id)).toBe(true);
      expect((await findUser(user.id))?.email).toBe(user.email);
      const organizations = await db
        .select()
        .from(schema.organizationTable)
        .where(eq(schema.organizationTable.id, organization.id));
      expect(organizations).toHaveLength(1);
    });
  });
});
