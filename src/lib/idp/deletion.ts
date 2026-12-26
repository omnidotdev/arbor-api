import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, isNull } from "drizzle-orm";

import {
  agentTable,
  organizationMemberTable,
  organizationTable,
  personalAccessTokenTable,
  projectTable,
  purgedOrganizationTable,
  repositoryCollaboratorTable,
  repositoryRedirectTable,
  repositoryTable,
  testerApplicationTable,
  topicTable,
  userTable,
} from "lib/db/schema";
import { describeError, inDeletionTransaction } from "./deletionTransaction";
import {
  DELETED_USER_NAME,
  newPlaceholderUsername,
  placeholderEmail,
} from "./placeholder";
import {
  defaultStorageTaskDeps,
  lockRepositories,
  pendingStorageTasks,
  recordStorageMoves,
  recordStoragePurges,
  runStorageTasks,
  storageTargetClear,
} from "./storageTasks";

import type { Database, Transaction } from "./deletionTransaction";
import type { RepositoryStorage, StorageTaskDeps } from "./storageTasks";

export { describeError } from "./deletionTransaction";
export { DELETED_USER_NAME } from "./placeholder";

/** What an account deletion removed */
export interface UserDeletionResult {
  /** Accounts removed (0 when already gone) */
  deleted: number;
  /** Personal repositories deleted with the account */
  repositoriesDeleted: number;
  /** Workspace repositories the account created, kept for their workspace */
  workspaceRepositoriesKept: number;
  /** Storage tasks (removals and moves) finished already */
  storageDone: number;
  /** Storage tasks the sweep still has to finish */
  storagePending: number;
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
 * again), and its username becomes a random `deleted-<hex>` (see
 * `./placeholder`), which frees the handle for whoever claims it next.
 *
 * A workspace repository's storage and clone path is `{username}/{slug}`, so
 * each one the person created moves to `deleted-<hex>/{slug}`, and its old
 * path is kept as a redirect, so clones, remotes and build read tokens keep
 * working (unless the old username is an email address, which is not
 * kept). A repository someone creates at that path later wins over the
 * redirect. The storage moves after commit and is retried until done (see
 * `lib/idp/storageTasks`).
 *
 * Removed with the account: what belonged to the person alone, that is
 * repositories (with their git storage and search documents), projects,
 * agents and topics outside any workspace, their access tokens, workspace
 * memberships, collaborator grants and beta tester applications. Kept,
 * attributed to the placeholder: workspace repositories and projects they
 * created, and the pull requests, reviews and comments they wrote there.
 * Their personal workspace's content goes when the identity provider deletes
 * that workspace (`organization.deleted`).
 *
 * Idempotent: the identity provider can deliver `user.deleted` twice, and a
 * second delivery finds no account with that identity (or, if a sign-in
 * re-created one in between, removes that one the same way)
 * @param db - Database to delete from
 * @param identityProviderId - Identity provider user id
 */
/** Fresh placeholder usernames tried before a deletion gives up and retries */
const PLACEHOLDER_ATTEMPTS = 3;

/**
 * A placeholder username no account has and whose paths are clear for every
 * repository about to move there, so a move never lands on storage that is
 * already in use or still has work pending. With 96 random bits a clash
 * means something is wrong, so after a few tries the deletion throws and
 * the delivery is retried
 */
const choosePlaceholder = async (
  tx: Transaction,
  moving: RepositoryStorage[],
  deps: StorageTaskDeps,
): Promise<string> => {
  for (let attempt = 0; attempt < PLACEHOLDER_ATTEMPTS; attempt++) {
    const placeholder = newPlaceholderUsername();
    const [taken] = await tx
      .select({ id: userTable.id })
      .from(userTable)
      .where(eq(userTable.username, placeholder))
      .limit(1);
    if (taken) continue;

    let clear = true;
    for (const { slug } of moving) {
      if (!(await storageTargetClear(tx, placeholder, slug, deps))) {
        clear = false;
        break;
      }
    }
    if (clear) return placeholder;
  }

  throw new Error("No clear placeholder path for workspace repositories");
};

export const deleteUserByIdentity = async (
  db: Database,
  identityProviderId: string,
  deps: StorageTaskDeps = defaultStorageTaskDeps,
): Promise<UserDeletionResult> => {
  const result = await inDeletionTransaction(db, async (tx) => {
    // Lock order: the user, then their repositories, as every deletion takes
    // them
    const [user] = await tx
      .select({ id: userTable.id, username: userTable.username })
      .from(userTable)
      .where(eq(userTable.identityProviderId, identityProviderId))
      .for("update");

    if (!user)
      return {
        deleted: 0,
        repositoryIds: [] as string[],
        repositoriesDeleted: 0,
        workspaceRepositoriesKept: 0,
      };

    const owned = await lockRepositories(
      tx,
      eq(repositoryTable.ownerId, user.id),
    );
    const personal = owned.filter(({ organizationId }) => !organizationId);
    const kept = owned.filter(({ organizationId }) => organizationId);
    const placeholder = await choosePlaceholder(tx, kept, deps);

    // Personal repositories go, their storage after commit
    await recordStoragePurges(tx, personal);
    if (personal.length > 0)
      await tx.delete(repositoryTable).where(
        inArray(
          repositoryTable.id,
          personal.map(({ repositoryId }) => repositoryId),
        ),
      );

    // Workspace repositories move to the placeholder's path, the old path
    // kept as a redirect. Not when the old username is an email address:
    // keeping it would keep the person's email, so those clone URLs stop
    // working (a product that calls the workspace repository path again,
    // as Keystone does on every publish, is handed the new one)
    const moving = kept.filter(
      ({ storageOwner }) => storageOwner !== placeholder,
    );
    await recordStorageMoves(tx, moving, placeholder);
    const redirected = moving.filter(
      ({ storageOwner }) => !storageOwner.includes("@"),
    );
    for (const {
      repositoryId,
      slug,
      storageOwner,
      organizationId,
    } of redirected) {
      await tx
        .insert(repositoryRedirectTable)
        .values({
          ownerUsername: storageOwner,
          slug,
          organizationId,
          repositoryId,
        })
        .onConflictDoUpdate({
          target: [
            repositoryRedirectTable.ownerUsername,
            repositoryRedirectTable.slug,
          ],
          set: { repositoryId, organizationId },
        });
    }
    // Nor are redirects left from the person's earlier moves when their
    // username was an email address, since each one keeps it
    if (user.username.includes("@"))
      await tx
        .delete(repositoryRedirectTable)
        .where(eq(repositoryRedirectTable.ownerUsername, user.username));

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

    await tx
      .update(userTable)
      .set({
        identityProviderId: randomUUID(),
        name: DELETED_USER_NAME,
        username: placeholder,
        email: placeholderEmail(placeholder),
        avatarUrl: null,
        bio: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(userTable.id, user.id));

    return {
      deleted: 1,
      repositoryIds: owned.map(({ repositoryId }) => repositoryId),
      repositoriesDeleted: personal.length,
      workspaceRepositoriesKept: kept.length,
    };
  });

  const storage = await runStorageTasks(db, result.repositoryIds, deps);

  return {
    deleted: result.deleted,
    repositoriesDeleted: result.repositoriesDeleted,
    workspaceRepositoriesKept: result.workspaceRepositoriesKept,
    storageDone: storage.done,
    storagePending: storage.pending,
  };
};

/** What a workspace deletion removed */
export interface WorkspaceDeletionResult {
  /** Workspace rows removed (0 when already gone) */
  deleted: number;
  /** Repositories deleted with them */
  repositoriesDeleted: number;
  /** Storage tasks (removals) finished already */
  storageDone: number;
  /** Storage tasks the sweep still has to finish */
  storagePending: number;
}

/**
 * Delete the workspace for a deleted identity provider organization, and with
 * it everything the workspace holds: its repositories (with their pull
 * requests, stacks, merge queue, branch protection, collaborators, product
 * grants, relationships and old-path redirects), its agents, projects, topics,
 * relationship types, mirrored memberships and the tokens bound to it, all
 * removed by cascading foreign keys, then the repositories' git storage and
 * search documents (after commit, retried until done, see
 * `lib/idp/storageTasks`).
 *
 * The identity provider sends `organization.deleted` once the organization is
 * gone from it, so the id is recorded as purged and no later claim naming it
 * re-creates the workspace (`purged_organization`).
 *
 * Idempotent: deleting a workspace that is already gone deletes nothing
 * @param db - Database to delete from
 * @param idpOrganizationId - Identity provider organization id
 */
export const deleteWorkspaceForOrganization = async (
  db: Database,
  idpOrganizationId: string,
  deps: StorageTaskDeps = defaultStorageTaskDeps,
  options: { runStorageTasks?: boolean } = {},
): Promise<WorkspaceDeletionResult> => {
  // The tombstone commits on its own, before the deletion. Workspace creation
  // checks it after inserting a row (see `dropIfPurged`), so a creation racing
  // this deletion either sees it, or wrote its row first and the deletion
  // below removes it
  await db
    .insert(purgedOrganizationTable)
    .values({ idpOrganizationId })
    .onConflictDoNothing();

  const result = await inDeletionTransaction(db, async (tx) => {
    const workspaceIds = tx
      .select({ id: organizationTable.id })
      .from(organizationTable)
      .where(eq(organizationTable.idpOrganizationId, idpOrganizationId));
    const inWorkspace = inArray(repositoryTable.organizationId, workspaceIds);

    // Lock order: repositories, then the workspace, as an account deletion
    // takes them (it locks repositories, then a redirect it writes holds the
    // workspace). The repositories are read again under the workspace lock,
    // which no repository can be created into without
    await lockRepositories(tx, inWorkspace);
    const organizations = await tx
      .select({ id: organizationTable.id })
      .from(organizationTable)
      .where(eq(organizationTable.idpOrganizationId, idpOrganizationId))
      .orderBy(asc(organizationTable.id))
      .for("update");

    if (organizations.length === 0)
      return { deleted: 0, repositoryIds: [] as string[] };

    const repositories = await lockRepositories(tx, inWorkspace);
    await recordStoragePurges(tx, repositories);

    await tx.delete(organizationTable).where(
      inArray(
        organizationTable.id,
        organizations.map(({ id }) => id),
      ),
    );

    return {
      deleted: organizations.length,
      repositoryIds: repositories.map(({ repositoryId }) => repositoryId),
    };
  });

  const storage =
    options.runStorageTasks === false
      ? await pendingStorageTasks(db, result.repositoryIds)
      : await runStorageTasks(db, result.repositoryIds, deps);

  return {
    deleted: result.deleted,
    repositoriesDeleted: result.repositoryIds.length,
    storageDone: storage.done,
    storagePending: storage.pending,
  };
};

/** Workspaces the purge pass of the sweep handles at most, per pass */
const PURGED_WORKSPACE_SWEEP_LIMIT = 20;

/**
 * Purge workspace rows whose identity provider organization was deleted: one
 * a creation wrote just after the tombstone without seeing it, or one whose
 * deletion failed after the tombstone committed and ran out of retries. Each
 * goes through the full workspace deletion, its storage left to the storage
 * sweep that runs next
 * @returns How many workspaces were purged
 */
export const sweepPurgedWorkspaces = async (
  db: Database,
  deps: StorageTaskDeps = defaultStorageTaskDeps,
): Promise<number> => {
  const leftover = await db
    .selectDistinct({ idpOrganizationId: organizationTable.idpOrganizationId })
    .from(organizationTable)
    .innerJoin(
      purgedOrganizationTable,
      eq(
        purgedOrganizationTable.idpOrganizationId,
        organizationTable.idpOrganizationId,
      ),
    )
    .limit(PURGED_WORKSPACE_SWEEP_LIMIT);

  let purged = 0;
  for (const { idpOrganizationId } of leftover) {
    try {
      const result = await deleteWorkspaceForOrganization(
        db,
        idpOrganizationId,
        deps,
        { runStorageTasks: false },
      );
      purged += result.deleted;
    } catch (err) {
      console.warn(
        "[IDP Deletion] Could not purge a deleted workspace's rows, will retry",
        { idpOrganizationId, ...describeError(err) },
      );
    }
  }

  return purged;
};
