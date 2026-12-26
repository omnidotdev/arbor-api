import { eq } from "drizzle-orm";

import {
  repositoryRedirectTable,
  repositoryTable,
  userTable,
} from "lib/db/schema";
import { isSafePathSegment } from "lib/git/pathSegments";
import { describeError, inDeletionTransaction } from "./deletionTransaction";
import {
  defaultStorageTaskDeps,
  lockRepositories,
  recordStorageMoves,
  runStorageTasks,
} from "./storageTasks";

import type { Database } from "./deletionTransaction";
import type { StorageTaskDeps } from "./storageTasks";

/**
 * The usernames a person's handle falls back to when another row still holds
 * it, in order: the handle with a short suffix from their identity provider
 * id, then with the whole id
 */
export const usernameFallbacks = (
  handle: string,
  identityProviderId: string,
) => [
  `${handle}-${identityProviderId.slice(0, 8)}`,
  `${handle}-${identityProviderId}`,
];

/**
 * Whether a stored username already stands for a handle: the handle itself,
 * or one of its fallbacks. A suffixed username is kept on later sign-ins, so
 * the account's paths do not move each time the handle's holder changes
 */
export const usernameStandsFor = (
  username: string,
  handle: string,
  identityProviderId: string,
) =>
  username === handle ||
  usernameFallbacks(handle, identityProviderId).includes(username);

/**
 * Move an account to a new handle. The username is the owner segment of the
 * storage path of every repository the account owns (`{username}/{slug}`),
 * so this records a storage move for each one and keeps each old path as a
 * redirect (unless the old username is an email address), in the same
 * transaction as the username change, then runs the moves (retried by the
 * sweep, see `lib/idp/storageTasks`).
 *
 * Takes the handle if free, else its first free fallback. Refuses a handle
 * that is not one safe path segment. Never throws: a sign-in must not fail
 * because a handle could not be moved, and the next one tries again
 * @returns The username the account now has
 */
export const changeUsername = async (
  db: Database,
  userId: string,
  handle: string,
  identityProviderId: string,
  deps: StorageTaskDeps = defaultStorageTaskDeps,
): Promise<string | null> => {
  try {
    const result = await inDeletionTransaction(db, async (tx) => {
      // Lock order: the user, then their repositories, as account deletion
      const [user] = await tx
        .select({ username: userTable.username })
        .from(userTable)
        .where(eq(userTable.id, userId))
        .for("update");
      if (!user) return null;
      if (usernameStandsFor(user.username, handle, identityProviderId))
        return { username: user.username, repositoryIds: [] as string[] };

      // A handle that could not be a storage path segment is not taken, nor
      // is anything derived from it
      if (!isSafePathSegment(handle))
        return { username: user.username, repositoryIds: [] as string[] };

      let target: string | null = null;
      for (const candidate of [
        handle,
        ...usernameFallbacks(handle, identityProviderId),
      ]) {
        const [holder] = await tx
          .select({ id: userTable.id })
          .from(userTable)
          .where(eq(userTable.username, candidate))
          .limit(1);
        if (!holder) {
          target = candidate;
          break;
        }
      }
      if (!target)
        return { username: user.username, repositoryIds: [] as string[] };

      const owned = await lockRepositories(
        tx,
        eq(repositoryTable.ownerId, userId),
      );
      await recordStorageMoves(tx, owned, target);
      if (!user.username.includes("@")) {
        for (const { repositoryId, slug, organizationId } of owned) {
          await tx
            .insert(repositoryRedirectTable)
            .values({
              ownerUsername: user.username,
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
      }

      await tx
        .update(userTable)
        .set({ username: target, updatedAt: new Date().toISOString() })
        .where(eq(userTable.id, userId));

      console.info(
        JSON.stringify({
          type: "username_changed",
          userId,
          repositoriesMoved: owned.length,
          timestamp: new Date().toISOString(),
        }),
      );
      return {
        username: target,
        repositoryIds: owned.map(({ repositoryId }) => repositoryId),
      };
    });

    if (!result) return null;
    await runStorageTasks(db, result.repositoryIds, deps);
    return result.username;
  } catch (err) {
    console.warn(
      "[Auth] Could not move an account to its new handle, will retry at the next sign-in",
      { userId, ...describeError(err) },
    );
    return null;
  }
};
