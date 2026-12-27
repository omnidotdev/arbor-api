import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { makeSchema } from "postgraphile";
import { createWithPgClient, makePgService } from "postgraphile/adaptors/pg";
import { grafast } from "postgraphile/grafast";

import { confirmMembership } from "lib/auth/organizationMembership";
import {
  generatePersonalAccessToken,
  resolveUserFromPatOrThrow,
} from "lib/auth/personalAccessToken";
import { resolveUserFromToken } from "lib/auth/resolveUserFromToken";
import { FIRST_PARTY_SERVICE_USERS } from "lib/auth/serviceUsers";
import { UNRESTRICTED_SCOPE } from "lib/auth/tokenScope";
import * as schema from "lib/db/schema";
import {
  canReadRepository,
  resolveRepositoryRedirect,
  resolveRepositorySummary,
} from "lib/git/gitAccess";
import { createRepository } from "lib/repository/createRepository";
import { createWorkspaceRepository } from "lib/repository/createWorkspaceRepository";
import { NAME_UNAVAILABLE_MESSAGE } from "lib/repository/formerPath";
import {
  WORKSPACE_GONE_MESSAGE,
  ensureOrganization,
} from "lib/repository/purgedOrganization";
import { transferRepository } from "lib/repository/transferRepository";
import { transferWorkspaceRepository } from "lib/repository/transferWorkspaceRepository";
import {
  applyBackfill,
  planBackfill,
  probeIdentityProvider,
} from "./backfillDeletedWorkspaces";
import {
  DELETED_USER_NAME,
  deleteUserByIdentity,
  deleteWorkspace,
  sweepDeletedAccounts,
  sweepPurgedWorkspaces,
} from "./deletion";

import type { OrganizationClaim } from "@omnidotdev/providers";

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

/** Identity of a first-party product that may act for members */
const SERVICE_USER_IDENTITY = FIRST_PARTY_SERVICE_USERS.find(
  (user) => user.actsForMembers,
)?.identityProviderId as string;

const suffix = () => randomUUID().slice(0, 8);

const now = () => new Date().toISOString();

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
  { keyed = true, slug = `repo-${suffix()}` } = {},
) => {
  const id = randomUUID();
  const [repository] = await db
    .insert(schema.repositoryTable)
    .values({
      id,
      ownerId,
      organizationId,
      name: slug,
      slug,
      // Storage under its id, or still at `{username}/{slug}`
      storageKey: keyed ? id : null,
    })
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

/**
 * Sweep until `done`, since a pass takes a batch in random order and rows of
 * other tests may be waiting too
 */
const sweepUntil = async (done: () => Promise<boolean>) => {
  for (let pass = 0; pass < 40; pass++) {
    await sweepDeletedAccounts(db);
    if (await done()) return;
  }
  throw new Error("the sweep never got to it");
};

/** Sweep until the account's old username is replaced */
const sweepAccount = (id: string) =>
  sweepUntil(
    async () => (await findUser(id))?.username.startsWith("deleted-") ?? false,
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

    // The row no longer names them or resolves to them
    const row = await findUser(member.id);
    expect(row).toMatchObject({
      name: DELETED_USER_NAME,
      avatarUrl: null,
      bio: null,
    });
    expect(row?.username).toMatch(/^deleted-[0-9a-f]{24}$/);
    expect(row?.email).toBe(`${row?.username}@users.invalid`);
    expect(row?.identityProviderId).not.toBe(member.identityProviderId);

    // The teammate is untouched
    expect(await findUser(teammate.id)).toMatchObject({
      name: teammate.name,
      email: teammate.email,
    });
  });

  describe("personal workspaces", () => {
    /** A personal workspace with its owners' mirrored memberships */
    const personalWorkspace = async (...ownerIds: string[]) => {
      const workspace = await insertOrganization(true);
      for (const userId of ownerIds)
        await db.insert(schema.organizationMemberTable).values({
          userId,
          organizationId: workspace.id,
          roles: ["owner"],
        });
      return workspace;
    };

    /** Whether anyone, signed out, can read `{owner}/{slug}` */
    const anonymousCanRead = async (owner: string, slug: string) => {
      const summary = await resolveRepositorySummary(owner, slug, db);
      return summary ? canReadRepository(null, summary, db) : false;
    };

    const openPullRequest = async (repositoryId: string, authorId: string) => {
      const [pullRequest] = await db
        .insert(schema.pullRequestTable)
        .values({
          number: 1,
          repositoryId,
          authorId,
          title: "Change",
          sourceBranch: "feature",
          targetBranch: "master",
        })
        .returning();
      if (!pullRequest) throw new Error("pull request not inserted");
      return pullRequest;
    };

    test("a co-owner's deletion keeps their repository there, and others' work in it", async () => {
      const owner = await insertUser();
      const coOwner = await insertUser();
      const workspace = await personalWorkspace(owner.id, coOwner.id);
      const repository = await insertRepository(coOwner.id, workspace.id);
      const pullRequest = await openPullRequest(repository.id, owner.id);

      const result = await deleteUserByIdentity(db, coOwner.identityProviderId);

      expect(result).toMatchObject({
        anonymized: true,
        repositoriesDeleted: 0,
        workspaceRepositoriesKept: 1,
      });
      expect(await countRows("repository", "id", repository.id)).toBe(1);
      expect(await countRows("pull_request", "id", pullRequest.id)).toBe(1);
    });

    test("a workspace converted to a team, still marked personal, keeps its owner's work", async () => {
      const owner = await insertUser();
      const teammate = await insertUser();
      // Arbor's `is_personal` is only refreshed by a member's sign-in
      const converted = await personalWorkspace(owner.id, teammate.id);
      const repository = await insertRepository(owner.id, converted.id);
      const project = await insertProject(owner.id, converted.id);

      await deleteUserByIdentity(db, owner.identityProviderId);

      expect(await countRows("repository", "id", repository.id)).toBe(1);
      expect(await countRows("project", "id", project.id)).toBe(1);
    });

    test("account first, then workspace: the content goes, and the emptied row with it", async () => {
      const member = await insertUser();
      const own = await personalWorkspace(member.id);
      const repository = await insertRepository(member.id, own.id);
      const project = await insertProject(member.id, own.id);
      expect(await anonymousCanRead(member.username, repository.slug)).toBe(
        true,
      );

      // Kept until the workspace's own deletion
      expect(
        await deleteUserByIdentity(db, member.identityProviderId),
      ).toMatchObject({ anonymized: true, workspaceRepositoriesKept: 1 });
      expect(await countRows("repository", "id", repository.id)).toBe(1);

      const removed = await deleteWorkspace(db, own.idpOrganizationId);

      expect(removed).toEqual({
        deleted: 1,
        repositoriesDeleted: 1,
        accountsRemoved: 1,
      });
      expect(await countRows("repository", "id", repository.id)).toBe(0);
      expect(await countRows("project", "id", project.id)).toBe(0);
      expect(await anonymousCanRead(member.username, repository.slug)).toBe(
        false,
      );
      // Nothing references the row any more, so it no longer holds the handle
      expect(await findUser(member.id)).toBeUndefined();

      // Second deliveries of either change nothing
      expect(await deleteWorkspace(db, own.idpOrganizationId)).toEqual({
        deleted: 0,
        repositoriesDeleted: 0,
        accountsRemoved: 0,
      });
      expect(
        await deleteUserByIdentity(db, member.identityProviderId),
      ).toMatchObject({ deleted: 0 });
    });

    test("workspace first, then account: the content goes with the workspace", async () => {
      const member = await insertUser();
      const own = await personalWorkspace(member.id);
      const repository = await insertRepository(member.id, own.id);
      // Everything in the workspace goes with it, whoever made it
      const collaborator = await insertUser();
      const theirs = await insertRepository(collaborator.id, own.id);

      await deleteWorkspace(db, own.idpOrganizationId);
      const result = await deleteUserByIdentity(db, member.identityProviderId);

      expect(result).toMatchObject({
        deleted: 1,
        anonymized: false,
        repositoriesDeleted: 0,
      });
      expect(await findUser(member.id)).toBeUndefined();
      expect(await findUser(collaborator.id)).toEqual(collaborator);
      expect(await countRows("repository", "id", repository.id)).toBe(0);
      expect(await anonymousCanRead(member.username, repository.slug)).toBe(
        false,
      );
      expect(await countRows("repository", "id", theirs.id)).toBe(0);
      expect(
        await deleteUserByIdentity(db, member.identityProviderId),
      ).toMatchObject({ deleted: 0 });
    });

    test("a row still referenced elsewhere stays when the workspace's content goes", async () => {
      const member = await insertUser();
      const own = await personalWorkspace(member.id);
      await insertRepository(member.id, own.id);
      const friend = await insertUser();
      const friends = await insertRepository(friend.id, null);
      const pullRequest = await openPullRequest(friends.id, member.id);

      await deleteUserByIdentity(db, member.identityProviderId);
      const removed = await deleteWorkspace(db, own.idpOrganizationId);

      expect(removed.accountsRemoved).toBe(0);
      expect((await findUser(member.id))?.name).toBe(DELETED_USER_NAME);
      expect(await countRows("pull_request", "id", pullRequest.id)).toBe(1);
    });

    test("overlapping deliveries never leave the content behind", async () => {
      const OFFSETS_MS = [0, 1, 2, 3, 5, 8];
      const RUNS_PER_OFFSET = 12;
      let runs = 0;

      for (const offset of OFFSETS_MS) {
        for (let run = 0; run < RUNS_PER_OFFSET; run++) {
          const member = await insertUser();
          const own = await personalWorkspace(member.id);
          const repository = await insertRepository(member.id, own.id);

          // Alternate which event leads
          const account = () =>
            deleteUserByIdentity(db, member.identityProviderId);
          const workspace = () => deleteWorkspace(db, own.idpOrganizationId);
          const later = <T>(start: () => Promise<T>) =>
            Bun.sleep(offset).then(start);
          await (run % 2 === 0
            ? Promise.all([account(), later(workspace)])
            : Promise.all([workspace(), later(account)]));

          expect({
            offset,
            run,
            repository: await countRows("repository", "id", repository.id),
            account: await countRows("user", "id", member.id),
          }).toEqual({ offset, run, repository: 0, account: 0 });
          runs++;
        }
      }

      expect(runs).toBe(OFFSETS_MS.length * RUNS_PER_OFFSET);
    }, 60_000);
  });

  test("the storage of every repository it deletes is recorded for removal, and no other", async () => {
    const recorded = async (ids: string[]) =>
      (
        await db
          .select({ id: schema.repositoryStorageTaskTable.repositoryId })
          .from(schema.repositoryStorageTaskTable)
          .where(inArray(schema.repositoryStorageTaskTable.repositoryId, ids))
      )
        .map(({ id }) => id)
        .sort();
    const member = await insertUser();
    const team = await insertOrganization();
    const own = [
      await insertRepository(member.id, null),
      await insertRepository(member.id, null),
    ].map(({ id }) => id);
    const kept = (await insertRepository(member.id, team.id)).id;
    const all = [...own, kept];

    // A deletion that does not go through records nothing
    await db.execute(
      sql.raw(`create or replace function refuse() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$;
        create trigger refuse_update before update on "user" for each row when (old.id = '${member.id}') execute function refuse()`),
    );
    await expect(
      deleteUserByIdentity(db, member.identityProviderId),
    ).rejects.toThrow();
    await db.execute(
      sql.raw(`drop trigger refuse_update on "user"; drop function refuse()`),
    );
    expect(await recorded(all)).toEqual([]);

    await deleteUserByIdentity(db, member.identityProviderId);
    expect(await recorded(all)).toEqual([...own].sort());

    // The workspace's own deletion removes what was kept for it
    await deleteWorkspace(db, team.idpOrganizationId);
    expect(await recorded(all)).toEqual([...all].sort());
  });

  test("a repository being created during the deletion is counted, not lost", async () => {
    const member = await insertUser();
    const team = await insertOrganization();
    const creating = await (pool as Pool).connect();
    const slug = `racing-${suffix()}`;

    try {
      // A creation in flight: inserted, not yet committed
      await creating.query("begin");
      const inserted = await creating.query(
        "insert into repository (owner_id, organization_id, name, slug) values ($1, $2, $3, $3) returning id",
        [member.id, team.id, slug],
      );
      const repositoryId = inserted.rows[0].id as string;

      const deleting = deleteUserByIdentity(db, member.identityProviderId);
      // The deletion waits on the creation's hold on the account
      await Bun.sleep(200);
      await creating.query("commit");
      const result = await deleting;

      expect(result).toMatchObject({
        anonymized: true,
        workspaceRepositoriesKept: 1,
      });
      expect(await countRows("repository", "id", repositoryId)).toBe(1);
    } finally {
      creating.release();
    }
  });

  describe("work in other people's repositories keeps the row", () => {
    /** A repository of someone else's, with one pull request opened by `authorId` */
    const othersPullRequest = async (authorId: string) => {
      const owner = await insertUser();
      const repository = await insertRepository(owner.id, null);
      const [pullRequest] = await db
        .insert(schema.pullRequestTable)
        .values({
          number: 1,
          repositoryId: repository.id,
          authorId,
          title: "Change",
          sourceBranch: "feature",
          targetBranch: "master",
        })
        .returning();
      if (!pullRequest) throw new Error("pull request not inserted");
      return { owner, repository, pullRequest };
    };

    const expectKept = async (
      memberId: string,
      identityProviderId: string,
      table: string,
      id: string,
    ) => {
      const result = await deleteUserByIdentity(db, identityProviderId);
      expect(result).toMatchObject({ deleted: 1, anonymized: true });
      expect((await findUser(memberId))?.name).toBe(DELETED_USER_NAME);
      expect(await countRows(table, "id", id)).toBe(1);
    };

    test("a pull request they opened", async () => {
      const member = await insertUser();
      const { pullRequest } = await othersPullRequest(member.id);
      await expectKept(
        member.id,
        member.identityProviderId,
        "pull_request",
        pullRequest.id,
      );
    });

    test("a pull request they merged", async () => {
      const member = await insertUser();
      const { owner, pullRequest } = await othersPullRequest(
        (await insertUser()).id,
      );
      expect(owner).toBeDefined();
      await db
        .update(schema.pullRequestTable)
        .set({ state: "merged", mergedById: member.id })
        .where(eq(schema.pullRequestTable.id, pullRequest.id));
      // Without the row kept, the merge's reference would refuse the delete
      await expectKept(
        member.id,
        member.identityProviderId,
        "pull_request",
        pullRequest.id,
      );
    });

    test("a comment they wrote", async () => {
      const member = await insertUser();
      const { owner, pullRequest } = await othersPullRequest(
        (await insertUser()).id,
      );
      expect(owner).toBeDefined();
      const [comment] = await db
        .insert(schema.pullRequestCommentTable)
        .values({
          pullRequestId: pullRequest.id,
          authorId: member.id,
          body: "Looks good",
        })
        .returning();
      await expectKept(
        member.id,
        member.identityProviderId,
        "pull_request_comment",
        comment?.id as string,
      );
    });

    test("a review they gave", async () => {
      const member = await insertUser();
      const { pullRequest } = await othersPullRequest((await insertUser()).id);
      const [review] = await db
        .insert(schema.pullRequestReviewTable)
        .values({
          pullRequestId: pullRequest.id,
          reviewerId: member.id,
          state: "approved",
        })
        .returning();
      await expectKept(
        member.id,
        member.identityProviderId,
        "pull_request_review",
        review?.id as string,
      );
    });

    test("a stack they authored", async () => {
      const member = await insertUser();
      const owner = await insertUser();
      const repository = await insertRepository(owner.id, null);
      const [stack] = await db
        .insert(schema.stackTable)
        .values({
          repositoryId: repository.id,
          authorId: member.id,
          title: "Stack",
        })
        .returning();
      await expectKept(
        member.id,
        member.identityProviderId,
        "stack",
        stack?.id as string,
      );
    });

    test("their own pull requests in their own repositories do not", async () => {
      const member = await insertUser();
      const repository = await insertRepository(member.id, null);
      await db.insert(schema.pullRequestTable).values({
        number: 1,
        repositoryId: repository.id,
        authorId: member.id,
        mergedById: member.id,
        title: "Change",
        sourceBranch: "feature",
        targetBranch: "master",
      });

      const result = await deleteUserByIdentity(db, member.identityProviderId);

      expect(result).toMatchObject({ deleted: 1, anonymized: false });
      expect(await findUser(member.id)).toBeUndefined();
    });
  });

  test("a token of a deleted account kept for its work is refused", async () => {
    const member = await insertUser();
    const team = await insertOrganization();
    await insertRepository(member.id, team.id);
    await deleteUserByIdentity(db, member.identityProviderId);

    const resolve = async (userId: string) => {
      const { token, tokenHash, tokenPrefix } = generatePersonalAccessToken();
      await db.insert(schema.personalAccessTokenTable).values({
        userId,
        name: "Late",
        tokenHash,
        tokenPrefix,
      });
      return resolveUserFromPatOrThrow(
        token,
        db as unknown as Parameters<typeof resolveUserFromPatOrThrow>[1],
        async () => {},
      );
    };

    // As if created by a request that resolved the account just before
    expect(await resolve(member.id)).toBeNull();
    // A live account's token still works
    const live = await insertUser();
    expect((await resolve(live.id))?.user.id).toBe(live.id);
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

  describe("the username of a deleted account", () => {
    /** Where a clone URL's path leads: a live path, then a redirect */
    const leadsTo = async (owner: string, slug: string) => {
      const live = await resolveRepositorySummary(owner, slug, db);
      if (live) return live.id;
      const moved = await resolveRepositoryRedirect(owner, slug, db);
      if (!moved) return null;
      return (await resolveRepositorySummary(moved.owner, moved.repo, db))?.id;
    };
    const redirectsFor = (ownerUsername: string) =>
      db
        .select()
        .from(schema.repositoryRedirectTable)
        .where(eq(schema.repositoryRedirectTable.ownerUsername, ownerUsername));
    const create = (
      user: { id: string },
      slug: string,
      initStorage = async () => true,
    ) =>
      createRepository({
        observer: user,
        organizations: [],
        claimsSource: null,
        input: { name: slug, slug },
        db,
        initStorage,
      });

    test("is freed, and old clone paths still lead to what they left", async () => {
      const member = await insertUser();
      const team = await insertOrganization();
      const kept = await insertRepository(member.id, team.id);
      await deleteUserByIdentity(db, member.identityProviderId);

      expect(await leadsTo(member.username, kept.slug)).toBe(kept.id);
      const row = await findUser(member.id);
      expect(await leadsTo(row?.username as string, kept.slug)).toBe(kept.id);

      // The next account with the handle gets it, not a suffix, and cannot
      // take over the path of a repository it never had
      const next = await signIn({
        sub: randomUUID(),
        email: `${suffix()}@example.com`,
        preferred_username: member.username,
      });
      expect(next?.user.username).toBe(member.username);
      const user = next?.user as { id: string };
      expect(await create(user, kept.slug)).toMatchObject({
        rowId: null,
        error: NAME_UNAVAILABLE_MESSAGE,
      });
      expect(await leadsTo(member.username, kept.slug)).toBe(kept.id);
      // Any other name is theirs to use
      const own = await create(user, `own-${suffix()}`);
      expect(own.error).toBeNull();
      expect(own.ownerUsername).toBe(member.username);
    });

    test("stays while storage is still at its path, and goes once it is not", async () => {
      const member = await insertUser();
      const team = await insertOrganization();
      const legacy = await insertRepository(member.id, team.id, {
        keyed: false,
      });
      await insertRepository(member.id, team.id);

      await deleteUserByIdentity(db, member.identityProviderId);
      await sweepDeletedAccounts(db);
      const before = await findUser(member.id);
      expect(before).toMatchObject({
        name: DELETED_USER_NAME,
        username: member.username,
      });
      expect(await leadsTo(member.username, legacy.slug)).toBe(legacy.id);

      // The storage migration keys it on its id
      await db
        .update(schema.repositoryTable)
        .set({ storageKey: legacy.id })
        .where(eq(schema.repositoryTable.id, legacy.id));
      await sweepAccount(member.id);
      const after = await findUser(member.id);
      expect(after?.username).toMatch(/^deleted-[0-9a-f]{24}$/);
      expect(after?.email).toBe(`${after?.username}@users.invalid`);
      expect(await leadsTo(member.username, legacy.slug)).toBe(legacy.id);

      // Done once, never again
      await sweepDeletedAccounts(db);
      expect((await findUser(member.id))?.username).toBe(
        after?.username as string,
      );
    });

    test("is not kept anywhere when it is an email address", async () => {
      const address = `${suffix()}@example.com`;
      const earlier = `${suffix()}@example.com`;
      const member = await insertUser(address);
      const friend = await insertUser();
      const team = await insertOrganization();
      const kept = await insertRepository(member.id, team.id);
      const theirs = await insertRepository(friend.id, team.id);
      const redirect = (ownerUsername: string, repositoryId: string) => ({
        ownerUsername,
        slug: `old-${suffix()}`,
        repositoryId,
      });
      const plain = redirect(`plain-${suffix()}`, kept.id);
      await db
        .insert(schema.repositoryRedirectTable)
        .values([
          redirect(address, theirs.id),
          redirect(earlier, kept.id),
          plain,
        ]);

      await deleteUserByIdentity(db, member.identityProviderId);

      expect((await findUser(member.id))?.username).toMatch(/^deleted-/);
      expect(await redirectsFor(address)).toEqual([]);
      expect(await redirectsFor(earlier)).toEqual([]);
      expect(await redirectsFor(plain.ownerUsername)).toHaveLength(1);
    });

    test("a creation that takes a path of one's own ends the redirect there", async () => {
      const member = await insertUser();
      const team = await insertOrganization();
      const moved = await insertRepository((await insertUser()).id, team.id);
      const slug = `was-${suffix()}`;
      await db.insert(schema.repositoryRedirectTable).values({
        ownerUsername: member.username,
        slug,
        repositoryId: moved.id,
      });

      // A creation that fails leaves the old URL working
      expect((await create(member, slug, async () => false)).error).toBe(
        "Failed to initialize git repository",
      );
      expect(await leadsTo(member.username, slug)).toBe(moved.id);

      const created = await create(member, slug);
      expect(created.error).toBeNull();
      expect(await redirectsFor(member.username)).toEqual([]);
    });
  });

  describe("writes that arrive while the account is being deleted", () => {
    /**
     * Start `write` while a deletion holds the account, then let the deletion
     * finish
     */
    const during = async <T>(
      member: { id: string; identityProviderId: string },
      write: () => Promise<T>,
    ) => {
      const name = `hold_${suffix()}`;
      // The deletion stops for a moment after it took the account's row
      await db.execute(
        sql.raw(`create function ${name}() returns trigger language plpgsql as $$ begin perform pg_sleep(0.6); return new; end $$;
          create trigger ${name} before update on "user" for each row when (old.id = '${member.id}' and old.name <> '${DELETED_USER_NAME}') execute function ${name}()`),
      );
      try {
        const deleting = deleteUserByIdentity(db, member.identityProviderId);
        await Bun.sleep(250);
        const [written] = await Promise.all([write(), deleting]);
        return written;
      } finally {
        await db.execute(
          sql.raw(
            `drop trigger ${name} on "user"; drop function ${name}() cascade`,
          ),
        );
      }
    };

    test("a repository is refused", async () => {
      const member = await insertUser();
      const team = await insertOrganization();
      await insertRepository(member.id, team.id);
      const created = await during(member, () =>
        createRepository({
          observer: member,
          organizations: [],
          claimsSource: null,
          input: { name: "late", slug: "late" },
          db,
          initStorage: async () => true,
        }),
      );
      expect(created.error).toBe("Unauthorized");
      expect(await countRows("repository", "owner_id", member.id)).toBe(1);
    });

    test("a membership is not written", async () => {
      const member = await insertUser();
      const team = await insertOrganization();
      await insertRepository(member.id, team.id);
      await during(member, () =>
        confirmMembership(
          db,
          {
            userId: member.id,
            organizationId: team.id,
            roles: ["owner"],
            syncedAt: now(),
          },
          { refresh: true },
        ),
      );
      expect(await countRows("organization_member", "user_id", member.id)).toBe(
        0,
      );
    });
  });

  describe("the deleted account sweep", () => {
    test("finishes the cleanup of a deleted workspace that failed", async () => {
      const member = await insertUser();
      const teammate = await insertUser();
      const team = await insertOrganization();
      const left = await insertRepository(member.id, team.id);
      const theirs = await insertRepository(teammate.id, team.id);
      const project = await insertProject(member.id, team.id);
      await deleteUserByIdentity(db, member.identityProviderId);
      // Marked deleted, and nothing after that went through
      await db
        .update(schema.organizationTable)
        .set({ deletedAt: new Date() })
        .where(eq(schema.organizationTable.id, team.id));

      await sweepUntil(async () => !(await findUser(member.id)));

      expect(await countRows("repository", "id", left.id)).toBe(0);
      expect(await countRows("project", "id", project.id)).toBe(0);
      expect(await countRows("repository", "id", theirs.id)).toBe(1);
      expect(
        await countRows("repository_storage_task", "repository_id", left.id),
      ).toBe(1);
    });

    test("removes a row once the last work kept for others is gone, not before", async () => {
      const member = await insertUser();
      const friend = await insertUser();
      const repository = await insertRepository(friend.id, null);
      const [pullRequest] = await db
        .insert(schema.pullRequestTable)
        .values({
          number: 1,
          repositoryId: repository.id,
          authorId: member.id,
          title: "Change",
          sourceBranch: "feature",
          targetBranch: "master",
        })
        .returning();
      await deleteUserByIdentity(db, member.identityProviderId);

      await sweepDeletedAccounts(db);
      expect(await findUser(member.id)).toBeDefined();
      expect(await findUser(friend.id)).toEqual(friend);

      await db
        .delete(schema.pullRequestTable)
        .where(eq(schema.pullRequestTable.id, pullRequest?.id as string));
      await sweepUntil(async () => !(await findUser(member.id)));
      expect(await findUser(friend.id)).toEqual(friend);
    });
  });

  describe("workspace deletion", () => {
    const claimFor = (id: string): OrganizationClaim => ({
      id,
      name: "Gone",
      slug: "gone",
      type: "team",
      roles: ["owner"],
      teams: [],
    });
    const rowsFor = (idpOrganizationId: string) =>
      countRows("organization", "idp_organization_id", idpOrganizationId);

    test("deletes everything in the workspace, and nothing outside it", async () => {
      const member = await insertUser();
      const outsider = await insertUser();
      const gone = await insertOrganization();
      const kept = await insertOrganization();
      const repository = await insertRepository(member.id, gone.id);
      const second = await insertRepository(outsider.id, gone.id);
      const elsewhere = await insertRepository(member.id, kept.id);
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
        { userId: member.id, organizationId: gone.id, roles: ["owner"] },
        { userId: member.id, organizationId: kept.id, roles: ["owner"] },
      ]);
      const [agent] = await db
        .insert(schema.agentTable)
        .values({
          ownerId: member.id,
          organizationId: gone.id,
          name: "Agent",
          slug: `agent-${suffix()}`,
        })
        .returning();
      const project = await insertProject(member.id, gone.id);
      const [topic] = await db
        .insert(schema.topicTable)
        .values({ ownerId: member.id, organizationId: gone.id, title: "Topic" })
        .returning();
      const [token] = await db
        .insert(schema.personalAccessTokenTable)
        .values({
          userId: member.id,
          name: "Build read",
          tokenHash: randomUUID(),
          tokenPrefix: "arb_",
          permission: "read",
          boundOrganizationId: gone.id,
        })
        .returning();
      await db.insert(schema.repositoryRedirectTable).values({
        ownerUsername: member.username,
        slug: `old-${suffix()}`,
        organizationId: gone.id,
        repositoryId: repository.id,
      });

      expect(await deleteWorkspace(db, gone.idpOrganizationId)).toEqual({
        deleted: 1,
        repositoriesDeleted: 2,
        accountsRemoved: 0,
      });

      for (const [table, column, id] of [
        ["organization", "id", gone.id],
        ["repository", "organization_id", gone.id],
        ["repository", "id", second.id],
        ["pull_request", "id", pullRequest?.id],
        ["pull_request_comment", "pull_request_id", pullRequest?.id],
        ["repository_collaborator", "repository_id", repository.id],
        ["product_repository_grant", "repository_id", repository.id],
        ["repository_redirect", "repository_id", repository.id],
        ["organization_member", "organization_id", gone.id],
        ["agent", "id", agent?.id],
        ["project", "id", project.id],
        ["topic", "id", topic?.id],
        ["personal_access_token", "id", token?.id],
      ] as const)
        expect({
          table,
          rows: await countRows(table, column, id as string),
        }).toEqual({ table, rows: 0 });

      for (const [table, id, rows] of [
        ["repository_storage_task", repository.id, 1],
        ["repository_storage_task", second.id, 1],
        ["repository_storage_task", elsewhere.id, 0],
      ] as const)
        expect(await countRows(table, "repository_id", id)).toBe(rows);
      expect(await countRows("repository", "id", elsewhere.id)).toBe(1);
      expect(await countRows("repository", "id", personal.id)).toBe(1);
      expect(
        await countRows("organization_member", "organization_id", kept.id),
      ).toBe(1);
      expect(await findUser(member.id)).toEqual(member);
      expect(await findUser(outsider.id)).toEqual(outsider);
    });

    test("no claim made before it brings the workspace back", async () => {
      const member = await insertUser();
      const gone = await insertOrganization();
      const live = await insertOrganization();
      const repository = await insertRepository(member.id, live.id);
      await deleteWorkspace(db, gone.idpOrganizationId);
      const claims = [
        claimFor(gone.idpOrganizationId),
        claimFor(live.idpOrganizationId),
      ];
      const product = {
        id: member.id,
        identityProviderId: SERVICE_USER_IDENTITY,
      };
      const resolveMember = async () =>
        ({
          user: member,
          organizations: claims,
          claimsSource: "identity",
          scope: UNRESTRICTED_SCOPE,
        }) as const;

      const errors = [
        (
          await createWorkspaceRepository({
            observer: product,
            memberToken: "t",
            input: {
              idpOrganizationId: gone.idpOrganizationId,
              name: "site",
              slug: "site",
            },
            db,
            resolveMember,
          })
        ).error,
      ];
      for (const dryRun of [true, false]) {
        errors.push(
          (
            await transferRepository({
              observer: member,
              organizations: claims,
              claimsSource: "identity",
              input: {
                rowId: repository.id,
                toIdpOrganizationId: gone.idpOrganizationId,
                dryRun,
              },
              db,
            })
          ).error,
          (
            await transferWorkspaceRepository({
              observer: product,
              memberToken: "t",
              input: {
                fromIdpOrganizationId: live.idpOrganizationId,
                toIdpOrganizationId: gone.idpOrganizationId,
                slug: repository.slug,
                dryRun,
              },
              db,
              resolveMember,
            })
          ).error,
        );
      }

      expect(errors).toEqual(errors.map(() => WORKSPACE_GONE_MESSAGE));
      expect(await rowsFor(gone.idpOrganizationId)).toBe(0);
      expect(await countRows("repository", "organization_id", live.id)).toBe(1);
    });

    test("a creation the deletion ran past is refused, and its row goes at the next sweep", async () => {
      const gone = await insertOrganization();
      const claim = claimFor(gone.idpOrganizationId);
      await db
        .delete(schema.organizationTable)
        .where(eq(schema.organizationTable.id, gone.id));

      // The deletion runs whole just before the row is written
      let deleted = false;
      const racing = new Proxy(db, {
        get(target, key, receiver) {
          if (key !== "insert") return Reflect.get(target, key, receiver);
          return (table: typeof schema.organizationTable) => ({
            values: (values: typeof table.$inferInsert) => ({
              onConflictDoNothing: () => ({
                returning: async () => {
                  await deleteWorkspace(db, claim.id);
                  deleted = true;
                  return db.insert(table).values(values).returning();
                },
              }),
            }),
          });
        },
      });
      expect(await ensureOrganization(racing, claim)).toBeNull();
      expect(deleted).toBe(true);
      expect(await rowsFor(claim.id)).toBe(1);

      expect(await sweepPurgedWorkspaces(db)).toBeGreaterThanOrEqual(1);
      expect(await rowsFor(claim.id)).toBe(0);
    });

    test("a deletion that failed is finished by the sweep, and reported once it stays stuck", async () => {
      const member = await insertUser();
      const stuck = await insertOrganization();
      const next = await insertOrganization();
      const live = await insertOrganization();
      const repository = await insertRepository(member.id, stuck.id);
      const name = `refuse_${suffix()}`;
      await db.execute(
        sql.raw(`create function ${name}() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$;
          create trigger ${name} before delete on organization for each row when (old.id = '${stuck.id}') execute function ${name}()`),
      );
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const error = spyOn(console, "error").mockImplementation(() => {});
      const reports = () =>
        error.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.includes("workspace_purge_stuck"))
          .map((line) => JSON.parse(line));

      try {
        await expect(
          deleteWorkspace(db, stuck.idpOrganizationId),
        ).rejects.toThrow();
        // Whole or not at all: nothing went, and nothing is recorded to go
        expect(await countRows("repository", "id", repository.id)).toBe(1);
        expect(
          await countRows(
            "repository_storage_task",
            "repository_id",
            repository.id,
          ),
        ).toBe(0);

        // It holds up no other workspace, and is not reported at first
        await db
          .insert(schema.purgedOrganizationTable)
          .values({ idpOrganizationId: next.idpOrganizationId });
        await sweepPurgedWorkspaces(db);
        expect(await rowsFor(next.idpOrganizationId)).toBe(0);
        expect(await rowsFor(stuck.idpOrganizationId)).toBe(1);
        expect(reports()).toEqual([]);

        const purgedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
        await db
          .update(schema.purgedOrganizationTable)
          .set({ purgedAt: purgedAt.toISOString() })
          .where(
            eq(
              schema.purgedOrganizationTable.idpOrganizationId,
              stuck.idpOrganizationId,
            ),
          );
        await sweepPurgedWorkspaces(db);
        expect(reports()).toMatchObject([
          {
            type: "workspace_purge_stuck",
            organizationId: stuck.idpOrganizationId,
          },
        ]);
      } finally {
        warn.mockRestore();
        error.mockRestore();
        await db.execute(
          sql.raw(
            `drop trigger ${name} on organization; drop function ${name}()`,
          ),
        );
      }

      await sweepPurgedWorkspaces(db);
      expect(await rowsFor(stuck.idpOrganizationId)).toBe(0);
      expect(await rowsFor(live.idpOrganizationId)).toBe(1);
      expect(
        await countRows(
          "repository_storage_task",
          "repository_id",
          repository.id,
        ),
      ).toBe(1);
    });
  });

  describe("purging workspaces only marked deleted", () => {
    const markDeleted = (id: string, reason = "IDP organization deleted") =>
      db
        .update(schema.organizationTable)
        .set({ deletedAt: new Date(), deletionReason: reason })
        .where(eq(schema.organizationTable.id, id));

    test("takes only what the event marked, confirmed gone, with its storage migrated", async () => {
      const member = await insertUser();
      const workspaces = {
        gone: await insertOrganization(),
        exists: await insertOrganization(),
        unknown: await insertOrganization(),
        otherReason: await insertOrganization(),
        legacy: await insertOrganization(),
        live: await insertOrganization(),
      };
      const repositories = new Map<string, string>();
      for (const [name, { id }] of Object.entries(workspaces)) {
        const repository = await insertRepository(member.id, id, {
          keyed: name !== "legacy",
        });
        repositories.set(name, repository.id);
        if (name === "live") continue;
        await markDeleted(id, name === "otherReason" ? "orphaned" : undefined);
      }

      const nameOf = (idpOrganizationId: string) =>
        Object.entries(workspaces).find(
          ([, it]) => it.idpOrganizationId === idpOrganizationId,
        )?.[0];
      const checked: (string | undefined)[] = [];
      const plan = (
        await planBackfill(db, async (id) => {
          const name = nameOf(id);
          checked.push(name);
          return name === "gone" || name === "exists" ? name : "unknown";
        })
      ).filter(({ idpOrganizationId }) => nameOf(idpOrganizationId));

      expect(
        Object.fromEntries(
          plan.map((it) => [
            nameOf(it.idpOrganizationId),
            [it.repositories, it.action, it.reason],
          ]),
        ),
      ).toEqual({
        gone: [1, "purge", undefined],
        exists: [1, "skip", "exists_in_idp"],
        unknown: [1, "skip", "idp_unknown"],
        otherReason: [1, "skip", "other_deletion_reason"],
        legacy: [1, "skip", "storage_not_migrated"],
      });
      // Nothing is asked about a workspace that would be skipped anyway
      expect(checked).not.toContain("otherReason");
      expect(checked).not.toContain("legacy");

      expect(await applyBackfill(db, plan)).toEqual({
        purged: 1,
        repositoriesDeleted: 1,
      });
      for (const [name, { id }] of Object.entries(workspaces)) {
        const rows = name === "gone" ? 0 : 1;
        expect({
          name,
          workspace: await countRows("organization", "id", id),
          repository: await countRows(
            "repository",
            "id",
            repositories.get(name) as string,
          ),
        }).toEqual({ name, workspace: rows, repository: rows });
      }
      expect(
        await countRows(
          "repository_storage_task",
          "repository_id",
          repositories.get("gone") as string,
        ),
      ).toBe(1);
    });

    test("purges nothing a stale plan names", async () => {
      const restored = await insertOrganization();
      await markDeleted(restored.id);
      const plan = (await planBackfill(db, async () => "gone")).filter(
        (it) => it.idpOrganizationId === restored.idpOrganizationId,
      );
      expect(plan).toMatchObject([{ action: "purge" }]);

      // Restored between the listing and the apply
      await db
        .update(schema.organizationTable)
        .set({ deletedAt: null, deletionReason: null })
        .where(eq(schema.organizationTable.id, restored.id));

      expect((await applyBackfill(db, plan)).purged).toBe(0);
      expect(await countRows("organization", "id", restored.id)).toBe(1);
    });

    test("trusts the identity provider only once it knows a live workspace", async () => {
      const known = await insertOrganization();
      // A newer one it does not have does not spoil the check
      await insertOrganization();
      const answers = async (id: string) =>
        id === known.idpOrganizationId ? "exists" : "gone";

      expect(await probeIdentityProvider(db, answers)).toBe(true);
      expect(await probeIdentityProvider(db, async () => "gone")).toBe(false);
      expect(await probeIdentityProvider(db, async () => "unknown")).toBe(
        false,
      );
    });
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

  test("a client cannot delete an account, or register a deleted workspace, through GraphQL", async () => {
    const member = await insertUser();
    const team = await insertOrganization();
    const repository = await insertRepository(member.id, team.id);

    // The production preset, introspecting the test database. Imported here,
    // not at the top: the unit suite mocks some of the modules it pulls in,
    // and loads this file even when it skips it
    const { default: graphilePreset } = await import(
      "lib/config/graphile.config"
    );
    const { schema: graphqlSchema } = await makeSchema({
      ...graphilePreset,
      pgServices: [makePgService({ pool: pool as Pool })],
    });
    const mutate = async (
      source: string,
      variableValues: Record<string, unknown>,
      organizations: unknown[] = [],
    ) =>
      (await grafast({
        schema: graphqlSchema,
        source,
        variableValues,
        contextValue: {
          withPgClient: createWithPgClient({ pool: pool as Pool }),
          pgSettings: null,
          db,
          observer: member,
          organizations,
        },
      })) as { errors?: ReadonlyArray<{ message: string }> };
    const result = await mutate(
      "mutation ($id: UUID!) { deleteUser(input: { rowId: $id }) { clientMutationId } }",
      { id: member.id },
    );

    expect(result.errors?.length).toBeGreaterThan(0);
    expect(await findUser(member.id)).toEqual(member);
    expect(await countRows("repository", "id", repository.id)).toBe(1);

    // A claim from before the workspace was deleted
    const gone = `idp-org-${suffix()}`;
    await deleteWorkspace(db, gone);
    const registered = await mutate(
      "mutation ($id: String!) { createOrganization(input: { organization: { idpOrganizationId: $id } }) { clientMutationId } }",
      { id: gone },
      [{ id: gone, type: "team", roles: ["owner"] }],
    );
    expect(registered.errors?.[0]?.message).toBe(WORKSPACE_GONE_MESSAGE);
    expect(await countRows("organization", "idp_organization_id", gone)).toBe(
      0,
    );
  }, 60_000);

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
