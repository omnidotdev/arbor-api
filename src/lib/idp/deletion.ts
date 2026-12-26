import { randomUUID } from "node:crypto";

import { and, eq, isNull, sql } from "drizzle-orm";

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

import type { dbPool } from "lib/db/db";

type Database = typeof dbPool;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Display name a deleted account's remaining work is attributed to */
export const DELETED_USER_NAME = "Deleted user";

/** Transaction attempts when Postgres aborts one to break a deadlock */
const MAX_TRANSACTION_ATTEMPTS = 3;

/** Postgres error code of a database error, possibly wrapped by Drizzle */
const errorCode = (err: unknown): string | undefined => {
  const error = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = error?.code ?? error?.cause?.code;
  return typeof code === "string" ? code : undefined;
};

/**
 * What can be logged about an error: its name and code, never its message,
 * which can carry row values
 */
export const describeError = (err: unknown) => ({
  error: err instanceof Error ? err.name : typeof err,
  code: errorCode(err),
});

/**
 * Run deletion work in a transaction that cannot silently miss rows.
 *
 * Arbor's tables have row-level security enabled, and today only the table
 * owner (which the internal pool connects as) bypasses it, since no table is
 * set to FORCE. A delete run as a constrained role, or after a table is
 * forced, would match only the rows its policies show and report success.
 * `row_security = off` makes Postgres raise instead whenever a policy would
 * apply, so that case fails loudly and the delivery is retried, rather than
 * leaving data behind.
 *
 * A deadlock against a concurrent deletion is retried here; the work is
 * idempotent
 */
const inDeletionTransaction = async <T>(
  db: Database,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        await tx.execute(sql`set local row_security = off`);
        return work(tx);
      });
    } catch (err) {
      const code = errorCode(err);
      const retryable = code === "40P01" || code === "40001";
      if (!retryable || attempt >= MAX_TRANSACTION_ATTEMPTS) throw err;
    }
  }
};

/** What an account deletion removed */
export interface UserDeletionResult {
  /** Accounts removed (0 when already gone) */
  deleted: number;
  /** Personal repositories deleted with the account */
  repositoriesDeleted: number;
  /** Workspace repositories the account created, kept for their workspace */
  workspaceRepositoriesKept: number;
}

/**
 * Remove a deleted identity provider account from Arbor without taking any
 * workspace's work with it.
 *
 * Deleting the user row would cascade through `repository.owner_id` and
 * `project.owner_id` and delete every repository and project the person ever
 * created, in team workspaces too. So the row is kept as an anonymous
 * placeholder instead: its name, email, avatar and bio are cleared, its
 * identity provider id is replaced (so no sign-in or token resolves to it
 * again), and the username is replaced too unless it is still the storage
 * and clone path (`{username}/{slug}`) of a workspace repository.
 *
 * Removed with the account: what belonged to the person alone, that is
 * repositories, projects, agents and topics outside any workspace, their
 * access tokens, workspace memberships, collaborator grants and beta tester
 * applications. Kept, attributed to the placeholder: workspace repositories
 * and projects they created, and the pull requests, reviews and comments they
 * wrote there. Their personal workspace's content goes when the identity
 * provider deletes that workspace (`organization.deleted`).
 *
 * Idempotent: the identity provider can deliver `user.deleted` twice, and a
 * second delivery finds no account with that identity
 * @param db - Database to delete from
 * @param identityProviderId - Identity provider user id
 */
export const deleteUserByIdentity = async (
  db: Database,
  identityProviderId: string,
): Promise<UserDeletionResult> =>
  inDeletionTransaction(db, async (tx) => {
    // Lock order: the user, then their repositories, as every deletion takes
    // them
    const [user] = await tx
      .select({ id: userTable.id })
      .from(userTable)
      .where(eq(userTable.identityProviderId, identityProviderId))
      .for("update");

    if (!user)
      return {
        deleted: 0,
        repositoriesDeleted: 0,
        workspaceRepositoriesKept: 0,
      };

    const personal = await tx
      .delete(repositoryTable)
      .where(
        and(
          eq(repositoryTable.ownerId, user.id),
          isNull(repositoryTable.organizationId),
        ),
      )
      .returning({ id: repositoryTable.id });

    await tx
      .delete(projectTable)
      .where(
        and(
          eq(projectTable.ownerId, user.id),
          isNull(projectTable.organizationId),
        ),
      );
    await tx
      .delete(agentTable)
      .where(
        and(eq(agentTable.ownerId, user.id), isNull(agentTable.organizationId)),
      );
    await tx
      .delete(topicTable)
      .where(
        and(eq(topicTable.ownerId, user.id), isNull(topicTable.organizationId)),
      );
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

    const kept = await tx
      .select({ id: repositoryTable.id })
      .from(repositoryTable)
      .where(eq(repositoryTable.ownerId, user.id));

    await tx
      .update(userTable)
      .set({
        identityProviderId: randomUUID(),
        name: DELETED_USER_NAME,
        email: `deleted-${user.id}@users.invalid`,
        avatarUrl: null,
        bio: null,
        // The username is the storage path of the workspace repositories it
        // still owns, so it can only go when there are none
        ...(kept.length === 0 ? { username: `deleted-${user.id}` } : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(userTable.id, user.id));

    return {
      deleted: 1,
      repositoriesDeleted: personal.length,
      workspaceRepositoriesKept: kept.length,
    };
  });
