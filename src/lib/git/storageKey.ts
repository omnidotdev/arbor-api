import {
  ID_STORAGE_OWNER,
  UUID_PATTERN,
  isSafePathSegment,
} from "./pathSegments";

import type { dbPool } from "lib/db/db";

/**
 * Where a repository's bare git storage lives, as the two path segments the
 * storage layer takes: `{owner}/{name}.git`, on the local volume or in
 * arbor-git. Never the clone URL, which is `{owner username}/{slug}.git`
 * whatever the storage key is
 */
export interface StorageKey {
  owner: string;
  name: string;
}

/** The repository fields storage resolution reads */
export interface StorageKeyRepository {
  id: string;
  slug: string;
  /** Null while the storage is still at the legacy `{owner}/{slug}` path */
  storageKey: string | null;
  ownerId?: string | null;
  owner?: { username?: string | null } | null;
}

/** The storage key of a repository stored under its id */
export const idStorageKey = (repositoryId: string): StorageKey => {
  if (!UUID_PATTERN.test(repositoryId)) {
    throw new Error("Repository id is not a valid storage key");
  }
  return { owner: ID_STORAGE_OWNER, name: repositoryId };
};

/**
 * The storage key of a repository stored under its owner's username and slug,
 * or null when the owner cannot name a storage directory
 */
export const legacyStorageKey = (
  ownerUsername: string | null | undefined,
  slug: string,
): StorageKey | null =>
  isSafePathSegment(ownerUsername) && ownerUsername !== ID_STORAGE_OWNER
    ? { owner: ownerUsername, name: slug }
    : null;

/**
 * Where a repository's git storage lives, for a row read with its owner's
 * username. See {@link storageKeyFor}, which looks the owner up when it has to
 */
export const storageKeyWithOwner = (
  repository: Pick<StorageKeyRepository, "id" | "slug" | "storageKey">,
  ownerUsername: string | null | undefined,
): StorageKey | null => {
  if (repository.storageKey === undefined) {
    throw new Error("Repository was read without its storage key");
  }
  if (repository.storageKey === null) {
    return legacyStorageKey(ownerUsername, repository.slug);
  }
  if (repository.storageKey !== repository.id) {
    throw new Error("Repository storage key does not match its id");
  }
  return idStorageKey(repository.id);
};

/**
 * Resolve where a repository's git storage lives. Every git call site resolves
 * its storage here, so none can address the wrong directory.
 *
 * With `storageKey` set, storage is at `_id/<repository id>.git` and never
 * moves. Without it, storage is at the legacy `{ownerUsername}/{slug}.git`
 * (for workspace repositories too: always the owning member's username, never
 * the workspace slug), using the loaded `owner` relation when present and
 * looking the owner up by `ownerId` otherwise.
 *
 * Null when no legacy owner can be found. Throws when the row was read without
 * `storageKey`, or when the key is not the repository's own id, rather than
 * guess at a path that may hold another repository
 */
export const storageKeyFor = async (
  repository: StorageKeyRepository,
  db: Pick<typeof dbPool, "query">,
): Promise<StorageKey | null> => {
  const { ownerId, owner } = repository;
  if (repository.storageKey !== null || owner?.username || !ownerId) {
    return storageKeyWithOwner(repository, owner?.username);
  }

  const found = await db.query.userTable.findFirst({
    where: (table, { eq }) => eq(table.id, ownerId),
    columns: { username: true },
  });

  return storageKeyWithOwner(repository, found?.username);
};
