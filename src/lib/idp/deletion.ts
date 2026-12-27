import { randomUUID } from "node:crypto";

import { recordDeletedIdentity } from "@omnidotdev/providers/deleted-identity";
import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  like,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";

import {
  agentTable,
  organizationMemberTable,
  organizationTable,
  personalAccessTokenTable,
  projectTable,
  pullRequestCommentTable,
  pullRequestReviewTable,
  pullRequestTable,
  purgedOrganizationTable,
  repositoryCollaboratorTable,
  repositoryRedirectTable,
  repositoryTable,
  stackTable,
  testerApplicationTable,
  topicTable,
  userTable,
} from "lib/db/schema";
import { recordStoragePurges } from "lib/repository/storagePurge";
import {
  DELETED_ACCOUNT_EMAIL_PATTERN,
  deletedAccountHandle,
  isDeletedAccount,
} from "./deletedAccount";
import { describeError, inDeletionTransaction } from "./deletionTransaction";

import type { SQL } from "drizzle-orm";
import type { Database, Transaction } from "./deletionTransaction";

export { describeError } from "./deletionTransaction";

/** Display name of a deleted account kept for its work */
export const DELETED_USER_NAME = "Deleted user";

/** What an account deletion did */
export interface UserDeletionResult {
  /** Accounts deleted or anonymized (0 when already gone) */
  deleted: number;
  /** Whether the row was kept, anonymized, for work others still have */
  anonymized: boolean;
  /** The account's own repositories deleted with it */
  repositoriesDeleted: number;
  /** Workspace repositories kept, attributed to the anonymized row */
  workspaceRepositoriesKept: number;
  /** Workspace projects kept, attributed to the anonymized row */
  workspaceProjectsKept: number;
}

/** Tables of rows a user owns, each optionally in a workspace */
const OWNED_TABLES = [
  repositoryTable,
  projectTable,
  agentTable,
  topicTable,
] as const;
type OwnedTable = (typeof OWNED_TABLES)[number];

/**
 * Workspaces already deleted. Rows an account owns in one are its alone now,
 * so they go with the account. Rows in a live workspace (personal or not)
 * wait for that workspace's own `organization.deleted`, which removes what
 * deleted accounts left in it (see `markWorkspaceDeleted`): Arbor cannot tell
 * whose a personal workspace is (it can have co-owners, and a workspace
 * converted to a team keeps `is_personal`), and Gatekeeper sends that event,
 * retried, only once the workspace is really gone
 */
const deletedWorkspaces = (tx: Transaction) =>
  tx
    .select({ id: organizationTable.id })
    .from(organizationTable)
    .where(isNotNull(organizationTable.deletedAt));

/** Rows of `table` that were this account's alone */
const theirsAlone = (tx: Transaction, table: OwnedTable, userId: string) =>
  and(
    eq(table.ownerId, userId),
    or(
      isNull(table.organizationId),
      inArray(table.organizationId, deletedWorkspaces(tx)),
    ),
  );

/** How many rows of `table` the account still owns */
const countOwned = async (
  tx: Transaction,
  table: OwnedTable,
  userId: string,
) => {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(table)
    .where(eq(table.ownerId, userId));
  return row?.count ?? 0;
};

/**
 * Whether other people's repositories still hold work this account did:
 * pull requests it opened or merged, comments, reviews and stacks. Those rows
 * reference the account (and all but a merge cascade with it), so the row is
 * kept for them
 */
const hasWorkInOthersRepositories = async (tx: Transaction, userId: string) => {
  const checks = [
    tx
      .select({ id: pullRequestTable.id })
      .from(pullRequestTable)
      .where(
        or(
          eq(pullRequestTable.authorId, userId),
          eq(pullRequestTable.mergedById, userId),
        ),
      ),
    tx
      .select({ id: pullRequestCommentTable.id })
      .from(pullRequestCommentTable)
      .where(eq(pullRequestCommentTable.authorId, userId)),
    tx
      .select({ id: pullRequestReviewTable.id })
      .from(pullRequestReviewTable)
      .where(eq(pullRequestReviewTable.reviewerId, userId)),
    tx
      .select({ id: stackTable.id })
      .from(stackTable)
      .where(eq(stackTable.authorId, userId)),
  ];
  for (const check of checks) {
    if ((await check.limit(1)).length > 0) return true;
  }
  return false;
};

/**
 * What still references an account after its own rows are gone: rows it
 * owns in live workspaces, and its work in other people's repositories
 */
const whatKeepsRow = async (tx: Transaction, userId: string) => {
  const kept = {
    repositories: await countOwned(tx, repositoryTable, userId),
    projects: await countOwned(tx, projectTable, userId),
    agents: await countOwned(tx, agentTable, userId),
    topics: await countOwned(tx, topicTable, userId),
  };
  const keep =
    kept.repositories + kept.projects + kept.agents + kept.topics > 0 ||
    (await hasWorkInOthersRepositories(tx, userId));
  return { kept, keep };
};

/**
 * Give an anonymized account a random username in place of the person's own,
 * which is freed for whoever claims it next.
 *
 * The username is the owner segment of its repositories' clone URLs, so each
 * old path is kept as a redirect and clones, remotes and build tokens keep
 * working. Not when the username is an email address: a redirect would keep
 * the person's email, so those URLs stop working and redirects that already
 * carry one go too.
 *
 * A repository whose storage is still at its `{username}/{slug}` path needs
 * the username as it is, so while there is one nothing changes, and the sweep
 * tries again (see `sweepDeletedAccounts`)
 * @param user - The account, its row locked by the caller
 * @returns Whether the username was replaced
 */
const replaceUsername = async (
  tx: Transaction,
  user: { id: string; username: string },
): Promise<boolean> => {
  // Locked, so none changes how its storage is kept until this commits. The
  // keys are looked at here rather than filtered in SQL for the same reason
  const repositories = await tx
    .select({
      id: repositoryTable.id,
      slug: repositoryTable.slug,
      organizationId: repositoryTable.organizationId,
      storageKey: repositoryTable.storageKey,
    })
    .from(repositoryTable)
    .where(eq(repositoryTable.ownerId, user.id))
    .orderBy(asc(repositoryTable.id))
    .for("update");
  if (repositories.some(({ storageKey }) => storageKey === null)) return false;

  if (user.username.includes("@")) {
    await tx
      .delete(repositoryRedirectTable)
      .where(eq(repositoryRedirectTable.ownerUsername, user.username));
  } else {
    for (const { id, slug, organizationId } of repositories)
      await tx
        .insert(repositoryRedirectTable)
        .values({
          ownerUsername: user.username,
          slug,
          organizationId,
          repositoryId: id,
        })
        .onConflictDoUpdate({
          target: [
            repositoryRedirectTable.ownerUsername,
            repositoryRedirectTable.slug,
          ],
          set: { repositoryId: id, organizationId },
        });
  }

  // An address an earlier path of these repositories still carries
  if (repositories.length > 0)
    await tx.delete(repositoryRedirectTable).where(
      and(
        like(repositoryRedirectTable.ownerUsername, "%@%"),
        inArray(
          repositoryRedirectTable.repositoryId,
          repositories.map(({ id }) => id),
        ),
      ),
    );

  await tx
    .update(userTable)
    .set({ ...deletedAccountHandle(), updatedAt: new Date().toISOString() })
    .where(eq(userTable.id, user.id));
  return true;
};

/**
 * Delete an account the identity provider deleted.
 *
 * What was the person's alone goes: their repositories (the storage follows,
 * recorded in the same transaction), projects, agents and
 * topics outside any workspace or in a workspace already deleted, and their
 * access tokens, workspace memberships, collaborator grants and tester
 * applications. What they created in a live workspace (their personal
 * workspace included) stays until that workspace is deleted, and so do the
 * pull requests, comments, reviews and stacks they wrote in other people's
 * repositories. When there is any,
 * the row is kept and anonymized in place, since those rows reference it and
 * would cascade with it (or, for a merge, block the delete). Its username
 * becomes a random one (see `replaceUsername`). With nothing to keep, the row
 * is deleted outright, as before.
 *
 * One transaction. The deletion is recorded first, also when Arbor never saw
 * the account: that takes the identity's lock ahead of any row lock, so a
 * request creating the user (`upsertActiveUser`) either commits before the user
 * is read here, and is deleted, or waits and is refused. Idempotent: the identity
 * provider can deliver `user.deleted` twice, and the second delivery finds no
 * account with that identity (an anonymized row has a fresh random one)
 * @param db - Database to delete from
 * @param identityProviderId - Identity provider user id
 */
export const deleteUserByIdentity = async (
  db: Database,
  identityProviderId: string,
): Promise<UserDeletionResult> =>
  inDeletionTransaction(db, async (tx) => {
    await recordDeletedIdentity(tx, identityProviderId);

    // The first row locked, and only this one, as the workspace cleanup in
    // `markWorkspaceDeleted` locks accounts before anything else too. It
    // makes a repository being created for the account either count below or
    // wait for this to finish, and a repository or membership still waiting
    // then is refused (see `lockActiveUser`). A token written that late lands
    // on the anonymized row, which cannot sign in (see `isDeletedAccount`)
    const [user] = await tx
      .select({ id: userTable.id, username: userTable.username })
      .from(userTable)
      .where(eq(userTable.identityProviderId, identityProviderId))
      .for("update");

    if (!user)
      return {
        deleted: 0,
        anonymized: false,
        repositoriesDeleted: 0,
        workspaceRepositoriesKept: 0,
        workspaceProjectsKept: 0,
      };

    let repositoriesDeleted = 0;
    for (const table of OWNED_TABLES) {
      const removed = await tx
        .delete(table)
        .where(theirsAlone(tx, table, user.id))
        .returning({ id: table.id });
      if (table !== repositoryTable) continue;
      repositoriesDeleted = removed.length;
      // Their storage goes after this commits (see `lib/repository/storagePurge`)
      await recordStoragePurges(
        tx,
        removed.map(({ id }) => id),
      );
    }

    const { kept, keep: keepsRow } = await whatKeepsRow(tx, user.id);

    const result = {
      deleted: 1,
      anonymized: keepsRow,
      repositoriesDeleted,
      workspaceRepositoriesKept: kept.repositories,
      workspaceProjectsKept: kept.projects,
    };

    if (!keepsRow) {
      // Nothing to keep: the row goes, and its remaining rows cascade
      await tx.delete(userTable).where(eq(userTable.id, user.id));
      return result;
    }

    await tx
      .delete(personalAccessTokenTable)
      .where(eq(personalAccessTokenTable.userId, user.id));
    await tx
      .delete(organizationMemberTable)
      .where(eq(organizationMemberTable.userId, user.id));
    await tx
      .delete(repositoryCollaboratorTable)
      .where(eq(repositoryCollaboratorTable.userId, user.id));
    await tx
      .delete(testerApplicationTable)
      .where(eq(testerApplicationTable.userId, user.id));

    // A fresh random identity, so no sign-in resolves to the row again, and
    // an email no one receives, which also marks the row as deleted
    await tx
      .update(userTable)
      .set({
        identityProviderId: randomUUID(),
        name: DELETED_USER_NAME,
        email: deletedAccountHandle().email,
        avatarUrl: null,
        bio: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(userTable.id, user.id));
    await replaceUsername(tx, user);

    return result;
  });

/**
 * When a workspace is deleted, remove the rows in it owned by accounts that
 * were already deleted: kept only for the workspace, they now belong to no
 * one. An anonymized account left with nothing that references it is
 * deleted too, so it stops holding its username. Idempotent.
 *
 * Runs after the workspace's `deleted_at` has committed, and locks the
 * accounts owning rows in it (ordered by id) before reading which are
 * deleted. An account deletion running at the same time holds its own row
 * from its start: it either finishes first, so this reads the account as
 * deleted once the lock is granted, or it starts after, and then sees the
 * workspace as deleted and removes those rows itself
 */
const deleteDeletedAccountContent = async (
  db: Database,
  organizationIds: string[],
): Promise<{ repositoriesDeleted: number; accountsRemoved: number }> => {
  if (organizationIds.length === 0)
    return { repositoriesDeleted: 0, accountsRemoved: 0 };

  return inDeletionTransaction(db, async (tx) => {
    const ownersInWorkspaces = or(
      ...OWNED_TABLES.map((table) =>
        inArray(
          userTable.id,
          tx
            .select({ id: table.ownerId })
            .from(table)
            .where(inArray(table.organizationId, organizationIds)),
        ),
      ),
    );
    const locked = await tx
      .select({ id: userTable.id })
      .from(userTable)
      .where(ownersInWorkspaces)
      .orderBy(asc(userTable.id))
      .for("update");
    if (locked.length === 0)
      return { repositoriesDeleted: 0, accountsRemoved: 0 };

    // Read again now that the locks are held, so an account deletion that
    // committed while this waited counts
    const deletedAccounts = (
      await tx
        .select({ id: userTable.id })
        .from(userTable)
        .where(
          and(
            inArray(
              userTable.id,
              locked.map(({ id }) => id),
            ),
            like(userTable.email, DELETED_ACCOUNT_EMAIL_PATTERN),
          ),
        )
        .orderBy(asc(userTable.id))
    ).map(({ id }) => id);
    if (deletedAccounts.length === 0)
      return { repositoriesDeleted: 0, accountsRemoved: 0 };

    let repositoriesDeleted = 0;
    for (const table of OWNED_TABLES) {
      const removed = await tx
        .delete(table)
        .where(
          and(
            inArray(table.organizationId, organizationIds),
            inArray(table.ownerId, deletedAccounts),
          ),
        )
        .returning({ id: table.id });
      if (table !== repositoryTable) continue;
      repositoriesDeleted = removed.length;
      // Their storage goes after this commits (see `lib/repository/storagePurge`)
      await recordStoragePurges(
        tx,
        removed.map(({ id }) => id),
      );
    }

    let accountsRemoved = 0;
    for (const userId of deletedAccounts) {
      if ((await whatKeepsRow(tx, userId)).keep) continue;
      await tx.delete(userTable).where(eq(userTable.id, userId));
      accountsRemoved++;
    }

    return { repositoriesDeleted, accountsRemoved };
  });
};

/**
 * Finish with an account already deleted: remove its row when nothing
 * references it any more, or replace a username kept because storage still
 * used it. Changes nothing for an account that is not deleted
 */
const finishDeletedAccount = (
  db: Database,
  userId: string,
): Promise<"removed" | "replaced" | null> =>
  inDeletionTransaction(db, async (tx) => {
    const [user] = await tx
      .select({
        id: userTable.id,
        username: userTable.username,
        email: userTable.email,
      })
      .from(userTable)
      .where(eq(userTable.id, userId))
      .for("update");
    if (!user || !isDeletedAccount(user)) return null;
    if (!(await whatKeepsRow(tx, userId)).keep) {
      await tx.delete(userTable).where(eq(userTable.id, userId));
      return "removed";
    }
    // An anonymized row's own username is always its email's local part
    if (user.username === user.email.split("@")[0]) return null;
    return (await replaceUsername(tx, user)) ? "replaced" : null;
  });

/** Accounts, and workspaces, one sweep pass works through at most */
const SWEEP_BATCH_SIZE = 25;

/** What a pass of the deleted account sweep did */
export interface DeletedAccountSweepResult {
  /** Deleted accounts' repositories removed from deleted workspaces */
  repositoriesDeleted: number;
  /** Anonymized rows nothing references any more, removed */
  accountsRemoved: number;
  /** Anonymized rows whose old username was replaced */
  usernamesReplaced: number;
}

/**
 * Finish what a deletion could not at the time, for accounts already deleted:
 *
 * - remove what they left in workspaces marked deleted, when the workspace's
 *   own cleanup failed and its delivery ran out of retries
 * - remove an anonymized row once nothing references it any more, as when the
 *   last pull request or repository kept for others is deleted
 * - replace a username kept because storage still used it (see
 *   `replaceUsername`)
 *
 * Works in random order, so rows that keep failing hold up no others. A row
 * that fails is logged and left for the next pass
 */
export const sweepDeletedAccounts = async (
  db: Database,
): Promise<DeletedAccountSweepResult> => {
  const result: DeletedAccountSweepResult = {
    repositoriesDeleted: 0,
    accountsRemoved: 0,
    usernamesReplaced: 0,
  };
  const isDeleted = like(userTable.email, DELETED_ACCOUNT_EMAIL_PATTERN);
  /** Whether a deleted account owns a row of `table` matching `where` */
  const ownedByDeleted = (table: OwnedTable, where: SQL | undefined) =>
    exists(
      db
        .select({ id: table.id })
        .from(table)
        .innerJoin(userTable, eq(table.ownerId, userTable.id))
        .where(and(isDeleted, where)),
    );

  const workspaces = await db
    .select({ id: organizationTable.id })
    .from(organizationTable)
    .where(
      and(
        isNotNull(organizationTable.deletedAt),
        or(
          ...OWNED_TABLES.map((table) =>
            ownedByDeleted(
              table,
              eq(table.organizationId, organizationTable.id),
            ),
          ),
        ),
      ),
    )
    .orderBy(sql`random()`)
    .limit(SWEEP_BATCH_SIZE);
  for (const { id } of workspaces) {
    try {
      const removed = await deleteDeletedAccountContent(db, [id]);
      result.repositoriesDeleted += removed.repositoriesDeleted;
      result.accountsRemoved += removed.accountsRemoved;
    } catch (err) {
      console.warn(
        "[IDP Deletion] Could not finish a deleted workspace's cleanup, will retry",
        { organizationId: id, ...describeError(err) },
      );
    }
  }

  const references = [
    ...OWNED_TABLES.map((table) => table.ownerId),
    pullRequestTable.authorId,
    pullRequestTable.mergedById,
    pullRequestCommentTable.authorId,
    pullRequestReviewTable.reviewerId,
    stackTable.authorId,
  ];
  const unreferenced = and(
    ...references.map((column) =>
      notExists(
        db
          .select({ one: sql`1` })
          .from(column.table)
          .where(eq(column, userTable.id)),
      ),
    ),
  );
  const keepsOldUsername = and(
    // An anonymized row's own username is always its email's local part
    ne(userTable.username, sql`split_part(${userTable.email}, '@', 1)`),
    notExists(
      db
        .select({ id: repositoryTable.id })
        .from(repositoryTable)
        .where(
          and(
            eq(repositoryTable.ownerId, userTable.id),
            isNull(repositoryTable.storageKey),
          ),
        ),
    ),
  );
  const accounts = await db
    .select({ id: userTable.id })
    .from(userTable)
    .where(and(isDeleted, or(unreferenced, keepsOldUsername)))
    .orderBy(sql`random()`)
    .limit(SWEEP_BATCH_SIZE);
  for (const { id } of accounts) {
    try {
      const outcome = await finishDeletedAccount(db, id);
      if (outcome === "removed") result.accountsRemoved++;
      if (outcome === "replaced") result.usernamesReplaced++;
    } catch (err) {
      console.warn(
        "[IDP Deletion] Could not finish a deleted account, will retry",
        { userId: id, ...describeError(err) },
      );
    }
  }

  return result;
};

/** What a workspace deletion removed */
export interface WorkspaceDeletionResult {
  /** Workspace rows removed (0 when already gone) */
  deleted: number;
  /** Repositories deleted with them, their storage recorded for removal */
  repositoriesDeleted: number;
  /** Anonymized accounts removed, kept until now for work in the workspace */
  accountsRemoved: number;
}

/** The workspace's repositories, locked in the order every path takes them */
const lockRepositoriesIn = (tx: Transaction, idpOrganizationId: string) =>
  tx
    .select({ id: repositoryTable.id })
    .from(repositoryTable)
    .where(
      inArray(
        repositoryTable.organizationId,
        tx
          .select({ id: organizationTable.id })
          .from(organizationTable)
          .where(eq(organizationTable.idpOrganizationId, idpOrganizationId)),
      ),
    )
    .orderBy(asc(repositoryTable.id))
    .for("update");

/**
 * Handle `organization.deleted`: delete the workspace and everything in it,
 * whoever made it. Its repositories (with their pull requests, stacks, merge
 * queue, branch protection, collaborators, product grants, relationships and
 * redirects), agents, projects, topics, memberships and the tokens bound to it
 * go by cascading foreign keys, the repositories' git storage after commit
 * (see `lib/repository/storagePurge`), and then anonymized accounts nothing
 * references any more.
 *
 * The identity provider sends the event once the organization is gone from it,
 * so the id is recorded as purged, and no later claim naming it brings the
 * workspace back (`purged_organization`). Idempotent: deleting a workspace
 * that is already gone deletes nothing
 * @param db - Database to delete from
 * @param idpOrganizationId - Identity provider organization id
 */
export const deleteWorkspace = async (
  db: Database,
  idpOrganizationId: string,
): Promise<WorkspaceDeletionResult> => {
  // Commits on its own, before the deletion: creating a workspace row checks
  // it afterwards (`ensureOrganization`), so a creation racing this either
  // sees it, or wrote its row first and the deletion below removes it. It also
  // leaves the sweep something to find when the deletion fails
  await db
    .insert(purgedOrganizationTable)
    .values({ idpOrganizationId })
    .onConflictDoNothing();

  const { ownerIds, ...result } = await inDeletionTransaction(
    db,
    async (tx) => {
      // Repositories before the workspace, as an account deletion takes them
      // (a redirect it writes holds the workspace). Read again under the
      // workspace's lock, which no repository can be created in without
      await lockRepositoriesIn(tx, idpOrganizationId);
      const organizationIds = (
        await tx
          .select({ id: organizationTable.id })
          .from(organizationTable)
          .where(eq(organizationTable.idpOrganizationId, idpOrganizationId))
          .orderBy(asc(organizationTable.id))
          .for("update")
      ).map(({ id }) => id);
      if (organizationIds.length === 0)
        return { deleted: 0, repositoriesDeleted: 0, ownerIds: [] };

      const repositories = await lockRepositoriesIn(tx, idpOrganizationId);
      await recordStoragePurges(
        tx,
        repositories.map(({ id }) => id),
      );

      const ownerIds = new Set<string>();
      for (const table of OWNED_TABLES)
        for (const { ownerId } of await tx
          .selectDistinct({ ownerId: table.ownerId })
          .from(table)
          .where(inArray(table.organizationId, organizationIds)))
          ownerIds.add(ownerId);

      await tx
        .delete(organizationTable)
        .where(inArray(organizationTable.id, organizationIds));

      return {
        deleted: organizationIds.length,
        repositoriesDeleted: repositories.length,
        ownerIds: [...ownerIds],
      };
    },
  );

  // Accounts are locked before repositories everywhere else, so this waits for
  // the deletion above to commit. What fails here is the account sweep's
  let accountsRemoved = 0;
  for (const userId of ownerIds) {
    try {
      if ((await finishDeletedAccount(db, userId)) === "removed")
        accountsRemoved++;
    } catch (err) {
      console.warn(
        "[IDP Deletion] Could not finish a deleted account, will retry",
        { userId, ...describeError(err) },
      );
    }
  }

  return { ...result, accountsRemoved };
};

/** How long after its deletion a workspace that is still there is stuck */
const STUCK_WORKSPACE_MS = 60 * 60 * 1000;

/**
 * Delete workspaces recorded as purged whose rows are still there: the
 * deletion failed and its delivery ran out of retries, or a creation wrote the
 * row just as the deletion ran. In random order, so any number that keep
 * failing hold up no others
 * @returns How many workspaces were deleted
 */
export const sweepPurgedWorkspaces = async (db: Database): Promise<number> => {
  const leftover = await db
    .select({
      idpOrganizationId: purgedOrganizationTable.idpOrganizationId,
      purgedAt: purgedOrganizationTable.purgedAt,
    })
    .from(purgedOrganizationTable)
    .where(
      exists(
        db
          .select({ id: organizationTable.id })
          .from(organizationTable)
          .where(
            eq(
              organizationTable.idpOrganizationId,
              purgedOrganizationTable.idpOrganizationId,
            ),
          ),
      ),
    )
    .orderBy(sql`random()`)
    .limit(SWEEP_BATCH_SIZE);

  let deleted = 0;
  for (const { idpOrganizationId, purgedAt } of leftover) {
    try {
      deleted += (await deleteWorkspace(db, idpOrganizationId)).deleted;
    } catch (err) {
      console.warn(
        "[IDP Deletion] Could not delete a purged workspace, will retry",
        { organizationId: idpOrganizationId, ...describeError(err) },
      );
      // A stable, structured line for log alerting, like `storage_task_stuck`:
      // deleted data that keeps failing to go needs a person
      if (Date.now() - Date.parse(purgedAt) >= STUCK_WORKSPACE_MS)
        console.error(
          JSON.stringify({
            type: "workspace_purge_stuck",
            organizationId: idpOrganizationId,
            purgedAt,
            ...describeError(err),
            timestamp: new Date().toISOString(),
          }),
        );
    }
  }
  return deleted;
};
