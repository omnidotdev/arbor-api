import * as fs from "node:fs";
import { access, rename, rm } from "node:fs/promises";

import git from "isomorphic-git";
import http from "isomorphic-git/http/node";

import {
  cloneRepositoryViaBackend,
  deleteRepositoryViaBackend,
  getArborGitClient,
  getRepositoryInfoViaBackend,
  initRepositoryViaBackend,
  isArborGitEnabled,
  purgeRepositoryViaBackend,
  relocateRepositoryStrictViaBackend,
  relocateRepositoryViaBackend,
  renameRepositoryViaBackend,
  repositoryExistsStrictViaBackend,
  repositoryExistsViaBackend,
} from "./grpcClient";
import { assertRepositoryPathSegments } from "./pathSegments";
import {
  ensureOwnerDirectory,
  getRepositoryPath,
  gitStorageConfig,
} from "./storage.config";
import { resolveStorageOwner } from "./storageOwner";

import type { dbPool } from "lib/db/db";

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

    // Never initialize over storage already at the path: the bare-repository
    // init would keep it, and a new repository would inherit another one's
    // history (storage a deletion has not finished removing, or moving). The
    // backend refuses the same way
    const taken = await access(dir)
      .then(() => true)
      .catch(() => false);
    if (taken) {
      console.error(
        `[Git] Refused to init repository ${owner}/${repo}: storage already exists at the path`,
      );
      return false;
    }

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
      console.error(`[Git] Failed to init repository ${owner}/${repo}:`, error);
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
        error,
      );
      return false;
    }
  },

  /**
   * Make sure a repository's storage is gone. Unlike {@link delete} this
   * throws when the removal fails, and succeeds when there is nothing to
   * remove, so a caller can retry it until it resolves (see
   * `lib/idp/storageTasks`)
   */
  async purge(owner: string, repo: string): Promise<void> {
    // Throws on a path outside its owner, so nothing there is ever removed
    assertRepositoryPathSegments(owner, repo);
    const client = getArborGitClient();
    if (isArborGitEnabled() && client) {
      await purgeRepositoryViaBackend(client, owner, repo);
      return;
    }

    await rm(getRepositoryPath(owner, repo), { recursive: true, force: true });
  },

  /**
   * Whether there is storage at a path. Throws when that cannot be told
   * (backend unreachable, filesystem error), never guessing "not there"
   */
  async existsStrict(owner: string, repo: string): Promise<boolean> {
    assertRepositoryPathSegments(owner, repo);
    const client = getArborGitClient();
    if (isArborGitEnabled() && client) {
      return repositoryExistsStrictViaBackend(client, owner, repo);
    }

    try {
      await access(getRepositoryPath(owner, repo));
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return false;
      throw error;
    }
  },

  /**
   * Make sure a repository's storage is at `{newOwner}/{slug}.git`, moving it
   * from `{owner}/{slug}.git` when it is still there. Safe to repeat: storage
   * already at the new path (and gone from the old one) counts as moved, and
   * a repository that never had storage has nothing to move. Throws when the
   * move fails or both paths hold storage, so it is retried rather than
   * clobbering either
   * @returns Whether storage now sits at the new path
   */
  async moveStorage(
    owner: string,
    slug: string,
    newOwner: string,
  ): Promise<boolean> {
    // Throws on a path outside its owner, so nothing is moved from or to it
    assertRepositoryPathSegments(owner, slug);
    assertRepositoryPathSegments(newOwner, slug);
    if (owner === newOwner) return this.existsStrict(owner, slug);

    const atSource = await this.existsStrict(owner, slug);
    const atTarget = await this.existsStrict(newOwner, slug);

    if (!atSource) return atTarget;
    if (atTarget) {
      throw new Error("Storage exists at both the old and the new path");
    }

    const client = getArborGitClient();
    if (isArborGitEnabled() && client) {
      await relocateRepositoryStrictViaBackend(client, owner, slug, newOwner);
    } else {
      await ensureOwnerDirectory(newOwner);
      await rename(
        getRepositoryPath(owner, slug),
        getRepositoryPath(newOwner, slug),
      );
    }

    // A backend that predates owner moves renames in place instead, so
    // confirm where the storage is now
    if (
      !(await this.existsStrict(newOwner, slug)) ||
      (await this.existsStrict(owner, slug))
    ) {
      throw new Error("Storage did not move to the new path");
    }

    return true;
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
        error,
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
        error,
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
          error,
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
        `[Git] Failed to clone repository ${owner}/${repo} from ${url}:`,
        error,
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
 * Remove a repository's on-disk git storage given its row id.
 *
 * The on-disk owner directory is the owning user's username, for personal and
 * organization repositories alike: organization identity (name, slug) lives in
 * the IDP rather than the database, and the Smart-HTTP routes resolve a
 * repository from its owner username (see resolveRepositorySummary), so bare
 * repositories are always stored under {username}/{slug}.git. The row is
 * resolved while it is still present, then the storage is deleted from disk.
 *
 * Any failure (repository already gone, storage missing, filesystem error) is
 * logged server-side and swallowed so that repository deletion never fails, and
 * no internal detail leaks to the client, because of a storage-cleanup problem.
 */
export const deleteRepositoryStorageById = async (
  rowId: string,
  db: typeof dbPool,
): Promise<void> => {
  if (!rowId) return;

  try {
    const repository = await db.query.repositoryTable.findFirst({
      where: (table, { eq }) => eq(table.id, rowId),
      with: { owner: { columns: { username: true } } },
    });

    if (!repository) return;
    const ownerUsername = await resolveStorageOwner(repository, db);

    if (!ownerUsername) return;

    await repositoryService.delete(ownerUsername, repository.slug);
  } catch (error) {
    console.error(
      "[Git] Failed to remove repository storage on delete:",
      error,
    );
  }
};
