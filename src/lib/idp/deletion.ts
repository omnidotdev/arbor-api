import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";

import {
  agentTable,
  organizationMemberTable,
  organizationTable,
  personalAccessTokenTable,
  projectTable,
  repositoryCollaboratorTable,
  repositoryStoragePurgeTable,
  repositoryTable,
  testerApplicationTable,
  topicTable,
  userTable,
} from "lib/db/schema";
import { repositoryService } from "lib/git/repository.service";
import { arborIndexes, search } from "lib/search/client";

import type { SQL } from "drizzle-orm";
import type { dbPool } from "lib/db/db";
import type { SelectRepositoryStoragePurge } from "lib/db/schema";

type Database = typeof dbPool;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Identity provider deletions: a deleted workspace or account is removed from
 * Arbor for good, database rows and git storage alike.
 *
 * `organization.deleted` and `user.deleted` are final: the identity provider
 * sends them only once the workspace or account is gone for good (after its
 * own restore window), so nothing here is kept for a grace period. A deleted
 * account's work in team workspaces stays with those workspaces (see
 * `deleteUserByIdentity`).
 *
 * Rows go in one transaction, through cascading foreign keys. Git storage
 * cannot be part of that transaction, so the transaction records each deleted
 * repository's storage path in `repository_storage_purge` and the storage is
 * removed after commit; a removal that fails stays recorded and is retried by
 * `sweepRepositoryStoragePurges` until it succeeds.
 */

/** How the storage of a deleted repository is removed; seams for tests */
export interface StoragePurgeDeps {
  /** Make sure `{owner}/{slug}.git` is gone; throws when it could not be removed */
  purgeStorage: (owner: string, slug: string) => Promise<void>;
  /** Remove a repository's search document; throws on failure */
  unindex: (repositoryId: string) => Promise<void>;
}

const defaultDeps: StoragePurgeDeps = {
  purgeStorage: (owner, slug) => repositoryService.purge(owner, slug),
  unindex: async (repositoryId) => {
    if (!search) return;
    await search.deleteDocuments(arborIndexes.repositories.name, [
      repositoryId,
    ]);
  },
};

/** Most storage removals done inline after a deletion; the sweep does the rest */
const INLINE_PURGE_LIMIT = 50;

/** How long a claimed removal is left alone before it is tried again */
const PURGE_LEASE_MS = 10 * 60 * 1000;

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

/**
 * Lock the repositories a deletion removes and read their storage paths. Lock
 * order is the same in every deletion here: organization, then user, then
 * repositories by id
 */
const lockRepositories = (tx: Transaction, where: SQL | undefined) =>
  tx
    .select({
      repositoryId: repositoryTable.id,
      slug: repositoryTable.slug,
      storageOwner: userTable.username,
    })
    .from(repositoryTable)
    .innerJoin(userTable, eq(userTable.id, repositoryTable.ownerId))
    .where(where)
    .orderBy(asc(repositoryTable.id))
    .for("update", { of: repositoryTable });

/** Record the storage of repositories about to be deleted */
const recordStoragePurges = async (
  tx: Transaction,
  repositories: { repositoryId: string; slug: string; storageOwner: string }[],
) => {
  if (repositories.length === 0) return;

  await tx
    .insert(repositoryStoragePurgeTable)
    .values(repositories)
    .onConflictDoNothing({ target: repositoryStoragePurgeTable.repositoryId });
};

/**
 * A removal no other replica is working on, or one whose lease ran out.
 * Measured on the database clock, the same one that stamped the claim
 */
const claimable = () =>
  or(
    isNull(repositoryStoragePurgeTable.lastAttemptAt),
    lt(
      repositoryStoragePurgeTable.lastAttemptAt,
      sql`now() - make_interval(secs => ${PURGE_LEASE_MS / 1000})`,
    ),
  );

/**
 * Claim recorded removals: each claim starts a lease, so replicas running the
 * sweep at once never work on the same one
 */
const claimStoragePurges = (
  db: Database,
  where: SQL | undefined,
  limit: number,
): Promise<SelectRepositoryStoragePurge[]> =>
  db
    .update(repositoryStoragePurgeTable)
    .set({
      attempts: sql`${repositoryStoragePurgeTable.attempts} + 1`,
      lastAttemptAt: sql`now()`,
    })
    .where(
      inArray(
        repositoryStoragePurgeTable.id,
        db
          .select({ id: repositoryStoragePurgeTable.id })
          .from(repositoryStoragePurgeTable)
          .where(where)
          .orderBy(asc(repositoryStoragePurgeTable.createdAt))
          .limit(limit)
          .for("update", { skipLocked: true }),
      ),
    )
    .returning();

/**
 * Remove one deleted repository's git storage and search document, then its
 * record. A repository created at the same path since the deletion owns that
 * storage now, so it is left alone. Throws when anything could not be removed,
 * leaving the record for the next attempt
 */
const purgeOne = async (
  db: Database,
  purge: SelectRepositoryStoragePurge,
  deps: StoragePurgeDeps,
): Promise<void> => {
  const reclaimed = await inDeletionTransaction(db, (tx) =>
    tx
      .select({ id: repositoryTable.id })
      .from(repositoryTable)
      .innerJoin(userTable, eq(userTable.id, repositoryTable.ownerId))
      .where(
        and(
          eq(userTable.username, purge.storageOwner),
          eq(repositoryTable.slug, purge.slug),
        ),
      )
      .limit(1),
  );

  if (reclaimed.length === 0) {
    await deps.purgeStorage(purge.storageOwner, purge.slug);
  } else {
    console.warn(
      `[IDP Deletion] Storage of deleted repository ${purge.repositoryId} now belongs to another repository, left in place`,
    );
  }

  await deps.unindex(purge.repositoryId);

  await db
    .delete(repositoryStoragePurgeTable)
    .where(eq(repositoryStoragePurgeTable.id, purge.id));
};

/** Work through claimed removals; returns how many finished and how many are left */
const purgeClaimed = async (
  db: Database,
  claimed: SelectRepositoryStoragePurge[],
  deps: StoragePurgeDeps,
): Promise<{ purged: number; pending: number }> => {
  let purged = 0;

  for (const purge of claimed) {
    try {
      await purgeOne(db, purge, deps);
      purged++;
    } catch (err) {
      console.warn(
        `[IDP Deletion] Could not remove storage of deleted repository ${purge.repositoryId}, will retry`,
        { attempts: purge.attempts, ...describeError(err) },
      );
    }
  }

  return { purged, pending: claimed.length - purged };
};

/** Remove the storage just recorded for these repositories, up to a bound */
const purgeRecorded = async (
  db: Database,
  repositoryIds: string[],
  deps: StoragePurgeDeps,
) => {
  if (repositoryIds.length === 0) return { purged: 0, pending: 0 };

  const ids = repositoryIds.slice(0, INLINE_PURGE_LIMIT);
  const claimed = await claimStoragePurges(
    db,
    and(inArray(repositoryStoragePurgeTable.repositoryId, ids), claimable()),
    ids.length,
  );
  const result = await purgeClaimed(db, claimed, deps);

  return {
    purged: result.purged,
    pending: repositoryIds.length - result.purged,
  };
};

/** What a deletion removed */
export interface DeletionResult {
  /** Rows deleted (workspaces or accounts) */
  deleted: number;
  /** Repositories deleted with them */
  repositoriesDeleted: number;
  /** Repositories whose git storage is gone already */
  storagePurged: number;
  /** Repositories whose git storage the sweep still has to remove */
  storagePending: number;
}

/**
 * Delete the workspace for a deleted identity provider organization, and with
 * it everything the workspace holds: its repositories (with their pull
 * requests, stacks, merge queue, branch protection, collaborators, product
 * grants, relationships and old-path redirects), its agents, projects, topics,
 * relationship types, mirrored memberships and the tokens bound to it, all
 * removed by cascading foreign keys, then the repositories' git storage and
 * search documents.
 *
 * Idempotent: deleting a workspace that is already gone deletes nothing, and a
 * storage removal left over from an earlier attempt is picked up by the sweep
 * @param db - Database to delete from
 * @param idpOrganizationId - Identity provider organization id
 */
export const deleteWorkspaceForOrganization = async (
  db: Database,
  idpOrganizationId: string,
  deps: StoragePurgeDeps = defaultDeps,
): Promise<DeletionResult> => {
  const { deleted, repositoryIds } = await inDeletionTransaction(
    db,
    async (tx) => {
      const organizations = await tx
        .select({ id: organizationTable.id })
        .from(organizationTable)
        .where(eq(organizationTable.idpOrganizationId, idpOrganizationId))
        .orderBy(asc(organizationTable.id))
        .for("update");

      if (organizations.length === 0) return { deleted: 0, repositoryIds: [] };

      const organizationIds = organizations.map(({ id }) => id);
      const inWorkspace = inArray(
        repositoryTable.organizationId,
        organizationIds,
      );

      // The owners come before their repositories in the lock order. A
      // deleted account's placeholder can only give up its username once it
      // owns no repository, which may be now
      const owners = await tx
        .select({ id: userTable.id })
        .from(userTable)
        .where(
          inArray(
            userTable.id,
            tx
              .select({ id: repositoryTable.ownerId })
              .from(repositoryTable)
              .where(inWorkspace),
          ),
        )
        .orderBy(asc(userTable.id))
        .for("update");

      const repositories = await lockRepositories(tx, inWorkspace);
      await recordStoragePurges(tx, repositories);

      await tx
        .delete(organizationTable)
        .where(inArray(organizationTable.id, organizationIds));

      if (owners.length > 0) {
        await tx
          .update(userTable)
          .set({ username: sql`'deleted-' || ${userTable.id}` })
          .where(
            and(
              inArray(
                userTable.id,
                owners.map(({ id }) => id),
              ),
              eq(userTable.name, DELETED_USER_NAME),
              sql`${userTable.email} = 'deleted-' || ${userTable.id} || '@users.invalid'`,
              sql`not exists (select 1 from ${repositoryTable} where ${repositoryTable.ownerId} = ${userTable.id})`,
            ),
          );
      }

      return {
        deleted: organizations.length,
        repositoryIds: repositories.map(({ repositoryId }) => repositoryId),
      };
    },
  );

  const storage = await purgeRecorded(db, repositoryIds, deps);

  return {
    deleted,
    repositoriesDeleted: repositoryIds.length,
    storagePurged: storage.purged,
    storagePending: storage.pending,
  };
};

/** What an account deletion removed */
export interface UserDeletionResult extends DeletionResult {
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
 * repositories (with their git storage and search documents), projects,
 * agents and topics outside any workspace, their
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
  deps: StoragePurgeDeps = defaultDeps,
): Promise<UserDeletionResult> => {
  const { repositoryIds, ...result } = await inDeletionTransaction(
    db,
    async (tx) => {
      // Lock order: the user, then their repositories, as every deletion takes
      // them
      const [user] = await tx
        .select({ id: userTable.id })
        .from(userTable)
        .where(eq(userTable.identityProviderId, identityProviderId))
        .for("update");

      if (!user)
        return { deleted: 0, repositoryIds: [], workspaceRepositoriesKept: 0 };

      const personal = await lockRepositories(
        tx,
        and(
          eq(repositoryTable.ownerId, user.id),
          isNull(repositoryTable.organizationId),
        ),
      );
      await recordStoragePurges(tx, personal);
      const repositoryIds = personal.map(({ repositoryId }) => repositoryId);
      if (repositoryIds.length > 0)
        await tx
          .delete(repositoryTable)
          .where(inArray(repositoryTable.id, repositoryIds));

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
          and(
            eq(agentTable.ownerId, user.id),
            isNull(agentTable.organizationId),
          ),
        );
      await tx
        .delete(topicTable)
        .where(
          and(
            eq(topicTable.ownerId, user.id),
            isNull(topicTable.organizationId),
          ),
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
        repositoryIds,
        workspaceRepositoriesKept: kept.length,
      };
    },
  );

  const storage = await purgeRecorded(db, repositoryIds, deps);

  return {
    deleted: result.deleted,
    repositoriesDeleted: repositoryIds.length,
    storagePurged: storage.purged,
    storagePending: storage.pending,
    workspaceRepositoriesKept: result.workspaceRepositoriesKept,
  };
};

/** Most storage removals one sweep pass works through */
const SWEEP_BATCH_SIZE = 25;

/**
 * Retry storage removals left over from deletions: up to a batch per pass,
 * oldest first, each one at most once per lease
 * @returns How many removals finished
 */
export const sweepRepositoryStoragePurges = async (
  db: Database,
  deps: StoragePurgeDeps = defaultDeps,
): Promise<number> => {
  const claimed = await claimStoragePurges(db, claimable(), SWEEP_BATCH_SIZE);
  const { purged } = await purgeClaimed(db, claimed, deps);

  return purged;
};

/** How often leftover storage removals are retried */
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Retry leftover storage removals now and then on an interval, in process.
 * Every replica runs it; claims keep them from working on the same removal. A
 * failed pass is logged and retried on the next tick, and the timer never
 * holds the process open
 * @returns A function that stops the sweep
 */
export const startRepositoryStoragePurgeSweep = (
  sweep: () => Promise<number>,
  intervalMs: number = SWEEP_INTERVAL_MS,
): (() => void) => {
  const run = () =>
    sweep()
      .then((count) => {
        if (count)
          console.info(
            `[IDP Deletion] Removed storage of ${count} deleted repositories`,
          );
      })
      .catch((err) =>
        console.warn(
          "[IDP Deletion] Storage purge sweep failed:",
          describeError(err),
        ),
      );

  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();

  return () => clearInterval(timer);
};
