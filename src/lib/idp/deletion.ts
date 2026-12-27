import { randomBytes, randomUUID } from "node:crypto";

import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  like,
  or,
  sql,
} from "drizzle-orm";

import { removeOrganizationMemberships } from "lib/auth/organizationMembership";
import {
  agentTable,
  organizationMemberTable,
  organizationTable,
  personalAccessTokenTable,
  projectTable,
  pullRequestCommentTable,
  pullRequestReviewTable,
  pullRequestTable,
  repositoryCollaboratorTable,
  repositoryTable,
  stackTable,
  testerApplicationTable,
  topicTable,
  userTable,
} from "lib/db/schema";
import {
  DELETED_ACCOUNT_EMAIL_PATTERN,
  deletedAccountEmail,
} from "./deletedAccount";
import { inDeletionTransaction } from "./deletionTransaction";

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
 * Workspaces whose rows this account owns count as its own: workspaces
 * already deleted, and its own personal workspace. Gatekeeper deletes the
 * personal workspace with the account, and its `organization.deleted` only
 * marks the row, so its content goes here, as it did when the account's row
 * was deleted outright.
 *
 * Arbor does not record whose personal workspace it is. Gatekeeper makes its
 * owner its only `owner` member, so this reads the account's mirrored
 * membership. When that is gone (pruned as stale, or removed by the
 * workspace's deletion arriving first), the workspace is either already
 * marked deleted, or `deleteDeletedAccountContent` removes the content when
 * its deletion arrives. Rows in somebody else's personal workspace are kept,
 * like any workspace's
 */
const ownWorkspaces = (tx: Transaction, userId: string) =>
  tx
    .select({ id: organizationTable.id })
    .from(organizationTable)
    .where(
      or(
        isNotNull(organizationTable.deletedAt),
        and(
          eq(organizationTable.isPersonal, true),
          inArray(
            organizationTable.id,
            tx
              .select({ id: organizationMemberTable.organizationId })
              .from(organizationMemberTable)
              .where(
                and(
                  eq(organizationMemberTable.userId, userId),
                  sql`${organizationMemberTable.roles} @> '["owner"]'::jsonb`,
                ),
              ),
          ),
        ),
      ),
    );

/** Rows of `table` that were this account's alone */
const theirsAlone = (tx: Transaction, table: OwnedTable, userId: string) =>
  and(
    eq(table.ownerId, userId),
    or(
      isNull(table.organizationId),
      inArray(table.organizationId, ownWorkspaces(tx, userId)),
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
 * Delete an account the identity provider deleted.
 *
 * What was the person's alone goes: their repositories, projects, agents and
 * topics outside any workspace, in their own personal workspace or in a
 * workspace already deleted, and their access tokens, workspace memberships,
 * collaborator grants and tester applications. What others still have stays:
 * what they created in a workspace, and the pull requests, comments, reviews
 * and stacks they wrote in other people's repositories. When there is any,
 * the row is kept and anonymized in place, since those rows reference it and
 * would cascade with it (or, for a merge, block the delete). Its username is
 * kept, as it is the owner segment of its repositories' storage paths, so
 * nobody else can take the path either. With nothing to keep, the row is
 * deleted outright, as before.
 *
 * One transaction, locking the account first. Idempotent: the identity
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
    // Locked so concurrent deletions of this account run one after another.
    // A write for the account already waiting on the row (a repository, a
    // token, a membership) can still land once this commits, on the
    // anonymized row; such a row cannot sign in, and its tokens are refused
    // (see `isDeletedAccount`)
    const [user] = await tx
      .select({ id: userTable.id })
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
      if (table === repositoryTable) repositoriesDeleted = removed.length;
    }

    const kept = {
      repositories: await countOwned(tx, repositoryTable, user.id),
      projects: await countOwned(tx, projectTable, user.id),
      agents: await countOwned(tx, agentTable, user.id),
      topics: await countOwned(tx, topicTable, user.id),
    };
    const keepsRow =
      kept.repositories + kept.projects + kept.agents + kept.topics > 0 ||
      (await hasWorkInOthersRepositories(tx, user.id));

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
        email: deletedAccountEmail(randomBytes(12).toString("hex")),
        avatarUrl: null,
        bio: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(userTable.id, user.id));

    return result;
  });

/**
 * When a workspace is deleted, remove the rows in it owned by accounts that
 * were already deleted: kept only for the workspace, they now belong to no
 * one. This is the other order of a personal workspace's deletion (the
 * account's deletion first), and it holds for any workspace. Idempotent
 * @returns How many repositories were removed
 */
const deleteDeletedAccountContent = async (
  db: Database,
  organizationIds: string[],
): Promise<number> => {
  if (organizationIds.length === 0) return 0;

  return inDeletionTransaction(db, async (tx) => {
    const deletedAccounts = tx
      .select({ id: userTable.id })
      .from(userTable)
      .where(like(userTable.email, DELETED_ACCOUNT_EMAIL_PATTERN));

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
      if (table === repositoryTable) repositoriesDeleted = removed.length;
    }
    return repositoriesDeleted;
  });
};

/**
 * Handle `organization.deleted`: mark the workspace deleted, drop its
 * mirrored memberships so its repositories stop being visible to former
 * members at once, and remove what deleted accounts left in it. Idempotent
 * @param db - Database to write to
 * @param idpOrganizationId - Identity provider organization id
 * @param deletedAt - When the identity provider deleted it
 */
export const markWorkspaceDeleted = async (
  db: Database,
  idpOrganizationId: string,
  deletedAt: string,
) => {
  const marked = await db
    .update(organizationTable)
    .set({
      deletedAt: new Date(deletedAt),
      deletionReason: "IDP organization deleted",
      updatedAt: new Date().toISOString(),
    })
    .where(eq(organizationTable.idpOrganizationId, idpOrganizationId))
    .returning({ id: organizationTable.id });
  const organizationIds = marked.map(({ id }) => id);

  const membershipsRemoved = await removeOrganizationMemberships(
    db,
    organizationIds,
  );
  const deletedAccountRepositoriesRemoved = await deleteDeletedAccountContent(
    db,
    organizationIds,
  );

  return {
    organizationsMatched: marked.length,
    membershipsRemoved,
    deletedAccountRepositoriesRemoved,
  };
};
