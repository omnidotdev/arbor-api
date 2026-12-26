import { randomBytes, randomUUID } from "node:crypto";

import { and, eq, isNotNull, isNull } from "drizzle-orm";

import {
  agentTable,
  organizationMemberTable,
  personalAccessTokenTable,
  projectTable,
  repositoryCollaboratorTable,
  repositoryTable,
  testerApplicationTable,
  topicTable,
  userTable,
} from "lib/db/schema";
import { inDeletionTransaction } from "./deletionTransaction";

import type { Database, Transaction } from "./deletionTransaction";

export { describeError } from "./deletionTransaction";

/** Display name of a deleted account kept for its workspace content */
export const DELETED_USER_NAME = "Deleted user";

/** What an account deletion did */
export interface UserDeletionResult {
  /** Accounts deleted or anonymized (0 when already gone) */
  deleted: number;
  /** Whether the row was kept, anonymized, for its workspace content */
  anonymized: boolean;
  /** Repositories outside any workspace deleted with the account */
  repositoriesDeleted: number;
  /** Workspace repositories kept, attributed to the anonymized row */
  workspaceRepositoriesKept: number;
  /** Workspace projects kept, attributed to the anonymized row */
  workspaceProjectsKept: number;
}

/** Rows the account owns in a workspace, which stay with that workspace */
const countWorkspaceContent = async (tx: Transaction, userId: string) => {
  const count = async (
    table:
      | typeof repositoryTable
      | typeof projectTable
      | typeof agentTable
      | typeof topicTable,
  ) =>
    (
      await tx
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.ownerId, userId), isNotNull(table.organizationId)))
    ).length;

  return {
    repositories: await count(repositoryTable),
    projects: await count(projectTable),
    agents: await count(agentTable),
    topics: await count(topicTable),
  };
};

/**
 * Delete an account the identity provider deleted.
 *
 * What was the person's alone goes: repositories, projects, agents and
 * topics outside any workspace, their access tokens, workspace memberships,
 * collaborator grants and tester applications. What they created in a
 * workspace (their personal workspace included, which `organization.deleted`
 * removes) stays with it: when there is any, the row is kept and anonymized
 * in place, since those rows reference it and would cascade with it. Its
 * username is kept, as it is the owner segment of those repositories'
 * storage paths, so nobody else can take the path either. With no workspace
 * content the row is deleted, as before.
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
    // Held until commit: a repository or project created for this account
    // meanwhile waits on it, so it is counted below or finds the row gone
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

    const personalRepositories = await tx
      .delete(repositoryTable)
      .where(
        and(
          eq(repositoryTable.ownerId, user.id),
          isNull(repositoryTable.organizationId),
        ),
      )
      .returning({ id: repositoryTable.id });
    for (const table of [projectTable, agentTable, topicTable] as const) {
      await tx
        .delete(table)
        .where(and(eq(table.ownerId, user.id), isNull(table.organizationId)));
    }

    const kept = await countWorkspaceContent(tx, user.id);
    const keepsWorkspaceContent =
      kept.repositories + kept.projects + kept.agents + kept.topics > 0;

    const result = {
      deleted: 1,
      anonymized: keepsWorkspaceContent,
      repositoriesDeleted: personalRepositories.length,
      workspaceRepositoriesKept: kept.repositories,
      workspaceProjectsKept: kept.projects,
    };

    if (!keepsWorkspaceContent) {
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

    // A fresh random identity, so no sign-in or token resolves to the row
    // again, and an email no one receives
    await tx
      .update(userTable)
      .set({
        identityProviderId: randomUUID(),
        name: DELETED_USER_NAME,
        email: `deleted-${randomBytes(12).toString("hex")}@users.invalid`,
        avatarUrl: null,
        bio: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(userTable.id, user.id));

    return result;
  });
