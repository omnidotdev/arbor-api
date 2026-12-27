import * as fs from "node:fs";
import { access, rename, rm } from "node:fs/promises";

import git from "isomorphic-git";
import http from "isomorphic-git/http/node";

import describeGitError from "lib/logging/describeGitError";
import {
  cloneRepositoryViaBackend,
  deleteRepositoryViaBackend,
  getArborGitClient,
  getRepositoryInfoViaBackend,
  initRepositoryViaBackend,
  isArborGitEnabled,
  moveStorageViaBackend,
  purgeRepositoryViaBackend,
  relocateRepositoryViaBackend,
  renameRepositoryViaBackend,
  repositoryExistsViaBackend,
} from "./grpcClient";
import { ID_STORAGE_OWNER, assertRepositoryPathSegments } from "./pathSegments";
import {
  ensureOwnerDirectory,
  getRepositoryPath,
  gitStorageConfig,
} from "./storage.config";
import { idStorageKey, storageKeyFor } from "./storageKey";

import type { dbPool } from "lib/db/db";
import type { StorageMoveOutcome } from "./grpcClient";
import type { StorageKey } from "./storageKey";

/**
 * Whether every owner and slug is a safe storage path segment. Checked before
 * any storage operation, on the arbor-git backend as well as the local
 * volume, so a bad value is refused rather than acted on
 */
const safePaths = (...pairs: [owner: string, repo: string][]): boolean => {
  try {
    for (const [owner, repo] of pairs)
      assertRepositoryPathSegments(owner, repo);
    return true;
  } catch {
    console.error(
      "[Git] Refused a storage operation on an invalid repository path",
    );
    return false;
  }
};

/**
 * Repository lifecycle management.
 */
export const repositoryService = {
  /**
   * Initialize a new bare repository.
   */
  async init(owner: string, repo: string): Promise<boolean> {
    if (!safePaths([owner, repo])) return false;

    const client = getArborGitClient();
    if (isArborGitEnabled() && client) {
      return initRepositoryViaBackend(
        client,
        owner,
        repo,
        gitStorageConfig.defaultBranch,
      );
    }

    const dir = getRepositoryPath(owner, repo);

    try {
      // Ensure owner directory exists
      await ensureOwnerDirectory(owner);

      // Initialize bare repository
      await git.init({
        fs,
        dir,
        bare: true,
        defaultBranch: gitStorageConfig.defaultBranch,
      });

      return true;
    } catch (error) {
      console.error(
        `[Git] Failed to init repository ${owner}/${repo}:`,
        describeGitError(error),
      );
      return false;
    }
  },

  /**
   * Check if a repository exists on disk.
   */
  async exists(owner: string, repo: string): Promise<boolean> {
    if (!safePaths([owner, repo])) return false;

    const client = getArborGitClient();
    if (isArborGitEnabled() && client) {
      return repositoryExistsViaBackend(client, owner, repo);
    }

    const dir = getRepositoryPath(owner, repo);

    try {
      // Check if HEAD file exists (indicates a git repo)
      await fs.promises.access(`${dir}/HEAD`);
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Delete a repository from disk.
   */
  async delete(owner: string, repo: string): Promise<boolean> {
    if (!safePaths([owner, repo])) return false;

    const client = getArborGitClient();
    if (isArborGitEnabled() && client) {
      return deleteRepositoryViaBackend(client, owner, repo);
    }

    const dir = getRepositoryPath(owner, repo);

    try {
      await rm(dir, { recursive: true, force: true });
      return true;
    } catch (error) {
      console.error(
        `[Git] Failed to delete repository ${owner}/${repo}:`,
        describeGitError(error),
      );
      return false;
    }
  },

  /**
   * Make sure the storage kept under a repository's id is gone. Takes the id
   * rather than a path, so it can reach no other repository's storage. Unlike
   * {@link delete} it throws when the removal fails, so the caller can retry
   * until it resolves (see `lib/repository/storagePurge`)
   */
  async purge(repositoryId: string): Promise<void> {
    const { owner, name } = idStorageKey(repositoryId);
    const client = getArborGitClient();
    if (isArborGitEnabled() && client) {
      await purgeRepositoryViaBackend(client, owner, name);
      return;
    }

    await rm(getRepositoryPath(owner, name), { recursive: true, force: true });
  },

  /**
   * Move a repository's storage between its owner path and its id path, once
   * (see `lib/repository/migrateStorage`). Exactly one side must be the id
   * path. Safe to repeat: the outcome says what was found, and nothing is
   * touched unless only the source exists. Throws when it cannot tell
   */
  async moveStorage(
    from: StorageKey,
    to: StorageKey,
    { dryRun }: { dryRun: boolean },
  ): Promise<StorageMoveOutcome> {
    assertRepositoryPathSegments(from.owner, from.name);
    assertRepositoryPathSegments(to.owner, to.name);
    if ((from.owner === ID_STORAGE_OWNER) === (to.owner === ID_STORAGE_OWNER))
      throw new Error("A storage move goes between an owner and an id path");

    const client = getArborGitClient();
    if (isArborGitEnabled() && client)
      return moveStorageViaBackend(client, from, to, dryRun);

    const [source, target] = [from, to].map(({ owner, name }) =>
      getRepositoryPath(owner, name),
    ) as [string, string];
    const present = (path: string) =>
      access(path).then(
        () => true,
        (error) => {
          if ((error as { code?: string }).code === "ENOENT") return false;
          throw error;
        },
      );
    const [atSource, atTarget] = [await present(source), await present(target)];
    if (!atSource) return atTarget ? "already-moved" : "source-missing";
    if (atTarget) return "both-exist";
    if (!dryRun) {
      await ensureOwnerDirectory(to.owner);
      await rename(source, target);
    }
    return "moved";
  },

  /**
   * Rename a repository's on-disk storage by moving its bare directory.
   *
   * A rename only changes the slug, so the owner directory is unchanged and the
   * move is {owner}/{oldSlug}.git to {owner}/{newSlug}.git. The move is guarded
   * so it can never clobber another repository: if the target path already
   * exists the rename is refused. A missing source surfaces as a failure too, so
   * a caller never assumes the storage moved when it did not. Consistent with
   * the other methods, failures are logged server-side and returned as false
   * rather than thrown, so no internal detail leaks to the client.
   */
  async rename(
    owner: string,
    oldSlug: string,
    newSlug: string,
  ): Promise<boolean> {
    if (!safePaths([owner, oldSlug], [owner, newSlug])) return false;

    // Nothing to move when the slug is unchanged
    if (oldSlug === newSlug) return true;

    const client = getArborGitClient();
    if (isArborGitEnabled() && client) {
      return renameRepositoryViaBackend(client, owner, oldSlug, newSlug);
    }

    const oldPath = getRepositoryPath(owner, oldSlug);
    const newPath = getRepositoryPath(owner, newSlug);

    try {
      // Refuse to move onto an existing target so a rename never clobbers
      // another repository's storage
      const targetExists = await access(newPath)
        .then(() => true)
        .catch(() => false);

      if (targetExists) {
        console.error(
          `[Git] Failed to rename repository ${owner}/${oldSlug}: target ${owner}/${newSlug} already exists`,
        );
        return false;
      }

      await rename(oldPath, newPath);
      return true;
    } catch (error) {
      console.error(
        `[Git] Failed to rename repository ${owner}/${oldSlug} to ${owner}/${newSlug}:`,
        describeGitError(error),
      );
      return false;
    }
  },

  /**
   * Move a repository's on-disk storage to another owner path, as a transfer
   * to a new owner does: `{owner}/{slug}.git` to `{newOwner}/{slug}.git`. The
   * bare directory moves as-is, so every ref, object and its whole history
   * comes along. Guarded like {@link rename}: refused when the target exists
   * or the source is missing, and the result is checked afterwards, so a
   * caller never assumes storage moved when it did not
   */
  async relocate(
    owner: string,
    slug: string,
    newOwner: string,
  ): Promise<boolean> {
    if (!safePaths([owner, slug], [newOwner, slug])) return false;

    if (owner === newOwner) return true;

    const client = getArborGitClient();
    if (isArborGitEnabled() && client) {
      const moved = await relocateRepositoryViaBackend(
        client,
        owner,
        slug,
        newOwner,
        slug,
      );
      // A backend that predates owner moves renames in place instead, so
      // confirm the repository really is at the new path
      return (
        moved &&
        (await repositoryExistsViaBackend(client, newOwner, slug)) &&
        !(await repositoryExistsViaBackend(client, owner, slug))
      );
    }

    const oldPath = getRepositoryPath(owner, slug);
    const newPath = getRepositoryPath(newOwner, slug);

    try {
      const targetExists = await access(newPath)
        .then(() => true)
        .catch(() => false);
      if (targetExists) {
        console.error(
          `[Git] Failed to move repository ${owner}/${slug}: target ${newOwner}/${slug} already exists`,
        );
        return false;
      }

      await ensureOwnerDirectory(newOwner);
      await rename(oldPath, newPath);
      return true;
    } catch (error) {
      console.error(
        `[Git] Failed to move repository ${owner}/${slug} to ${newOwner}/${slug}:`,
        describeGitError(error),
      );
      return false;
    }
  },

  /**
   * Clone a repository from a remote URL.
   */
  async clone(
    owner: string,
    repo: string,
    url: string,
    options: {
      depth?: number;
      singleBranch?: boolean;
      ref?: string;
      onProgress?: (progress: {
        phase: string;
        loaded: number;
        total: number;
      }) => void;
    } = {},
  ): Promise<boolean> {
    if (!safePaths([owner, repo])) return false;

    const client = getArborGitClient();
    if (isArborGitEnabled() && client) {
      // onProgress is not streamed back from the backend. The URL may carry
      // credentials, so it is never logged
      try {
        await cloneRepositoryViaBackend(client, owner, repo, url, options);
        return true;
      } catch (error) {
        console.error(
          `[Git] Failed to clone repository ${owner}/${repo} via arbor-git:`,
          describeGitError(error),
        );
        return false;
      }
    }

    const dir = getRepositoryPath(owner, repo);

    try {
      await ensureOwnerDirectory(owner);

      await git.clone({
        fs,
        http,
        dir,
        url,
        depth: options.depth,
        singleBranch: options.singleBranch,
        ref: options.ref,
        onProgress: options.onProgress,
      });

      return true;
    } catch (error) {
      console.error(
        `[Git] Failed to clone repository ${owner}/${repo}:`,
        describeGitError(error),
      );
      return false;
    }
  },

  /**
   * Get repository statistics.
   */
  async getStats(
    owner: string,
    repo: string,
  ): Promise<{
    exists: boolean;
    isEmpty: boolean;
    defaultBranch: string | null;
    branchCount: number;
    tagCount: number;
  }> {
    if (!safePaths([owner, repo])) {
      return {
        exists: false,
        isEmpty: true,
        defaultBranch: null,
        branchCount: 0,
        tagCount: 0,
      };
    }

    const client = getArborGitClient();
    if (isArborGitEnabled() && client) {
      const info = await getRepositoryInfoViaBackend(client, owner, repo);
      if (!info) {
        return {
          exists: false,
          isEmpty: true,
          defaultBranch: null,
          branchCount: 0,
          tagCount: 0,
        };
      }
      return {
        exists: true,
        isEmpty: info.commitCount === 0,
        defaultBranch: info.defaultBranch || null,
        branchCount: info.branchCount,
        tagCount: info.tagCount,
      };
    }

    const dir = getRepositoryPath(owner, repo);

    const exists = await this.exists(owner, repo);
    if (!exists) {
      return {
        exists: false,
        isEmpty: true,
        defaultBranch: null,
        branchCount: 0,
        tagCount: 0,
      };
    }

    try {
      const branches = await git.listBranches({ fs, dir });
      const tags = await git.listTags({ fs, dir });

      let defaultBranch: string | null = null;
      try {
        defaultBranch = (await git.currentBranch({ fs, dir })) || null;
      } catch {
        // Empty repo or no HEAD
      }

      return {
        exists: true,
        isEmpty: branches.length === 0,
        defaultBranch,
        branchCount: branches.length,
        tagCount: tags.length,
      };
    } catch {
      return {
        exists: true,
        isEmpty: true,
        defaultBranch: null,
        branchCount: 0,
        tagCount: 0,
      };
    }
  },

  /**
   * Get the clone URL for a repository.
   */
  getCloneUrl(owner: string, repo: string, baseUrl: string): string {
    return `${baseUrl}/git/${owner}/${repo}.git`;
  },
};

/**
 * Remove the git storage of a repository still kept under its owner and slug,
 * given its row id.
 *
 * The row is read while it is still present, since it says where the storage
 * lives (see storageKeyFor), then the storage is deleted from disk. Storage
 * kept under the repository's id is left alone here: it can be named without
 * the row, so it goes after the row has (see `lib/repository/storagePurge`).
 *
 * Any failure (repository already gone, storage missing, filesystem error) is
 * logged server-side and swallowed so that repository deletion never fails, and
 * no internal detail leaks to the client, because of a storage-cleanup problem.
 */
export const deleteLegacyRepositoryStorage = async (
  rowId: string,
  db: typeof dbPool,
): Promise<void> => {
  if (!rowId) return;

  try {
    const repository = await db.query.repositoryTable.findFirst({
      where: (table, { eq }) => eq(table.id, rowId),
      with: { owner: { columns: { username: true } } },
    });

    if (!repository || repository.storageKey !== null) return;
    const storage = await storageKeyFor(repository, db);

    if (!storage) return;

    await repositoryService.delete(storage.owner, storage.name);
  } catch (error) {
    console.error(
      "[Git] Failed to remove repository storage on delete:",
      describeGitError(error),
    );
  }
};
