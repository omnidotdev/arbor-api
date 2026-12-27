import { mkdir, readdir, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import {
  getArborGitClient,
  getRepositorySizeViaBackend,
  isArborGitEnabled,
} from "./grpcClient";
import {
  InvalidRepositoryPathError,
  isSafePathSegment,
  isSafeRepositoryPath,
} from "./pathSegments";
import { storageKeyFor } from "./storageKey";

import type { dbPool } from "lib/db/db";
import type { StorageKey } from "./storageKey";

/**
 * Git storage configuration.
 */
export const gitStorageConfig = {
  /** Base path for all git repositories */
  repositoriesPath: process.env.GIT_REPOS_PATH || "/var/lib/arbor/repos",

  /**
   * Maximum repository size in bytes (default: 1GB). Enforced on every push,
   * personal and workspace repositories alike
   */
  maxRepoSize: Number(process.env.GIT_MAX_REPO_SIZE) || 1024 * 1024 * 1024,

  /** Maximum size in bytes of a single push (default: 256MB) */
  maxPushSize: Number(process.env.GIT_MAX_PUSH_SIZE) || 256 * 1024 * 1024,

  /** Maximum size in bytes of a fetch negotiation request (default: 16MB) */
  maxUploadRequestSize:
    Number(process.env.GIT_MAX_UPLOAD_REQUEST_SIZE) || 16 * 1024 * 1024,

  /** Default branch name for new repositories */
  defaultBranch: process.env.GIT_DEFAULT_BRANCH || "master",
};

/**
 * The owner directory, checked to sit directly under the base, so no owner
 * value can address a path outside it
 */
const ownerDirectory = (owner: string): string => {
  if (!isSafePathSegment(owner)) throw new InvalidRepositoryPathError();

  const base = resolve(gitStorageConfig.repositoriesPath);
  const ownerPath = resolve(base, owner);
  if (!ownerPath.startsWith(`${base}${sep}`)) {
    throw new InvalidRepositoryPathError();
  }

  return ownerPath;
};

/**
 * Get the filesystem path for a repository.
 * Repositories are stored as bare repos at: {basePath}/{owner}/{repo}.git, with
 * the two segments `storageKeyFor` resolves.
 * Throws `InvalidRepositoryPathError` unless the path stays inside the
 * owner's directory, so no owner or slug (`..`, `../victim/site`) can make a
 * delete, rename or init act on another repository's storage
 */
export function getRepositoryPath(owner: string, repo: string): string {
  const ownerPath = ownerDirectory(owner);
  if (!isSafeRepositoryPath(owner, repo))
    throw new InvalidRepositoryPathError();

  const repoPath = resolve(ownerPath, `${repo}.git`);
  if (!repoPath.startsWith(`${ownerPath}${sep}`)) {
    throw new InvalidRepositoryPathError();
  }

  return repoPath;
}

/**
 * Ensure the repositories directory exists.
 */
export async function ensureReposDirectory(): Promise<void> {
  await mkdir(gitStorageConfig.repositoriesPath, { recursive: true });
}

/**
 * Ensure the owner directory exists.
 */
export async function ensureOwnerDirectory(owner: string): Promise<void> {
  await mkdir(ownerDirectory(owner), { recursive: true });
}

// --- Storage size calculation ---

/** Cache TTL for repository size calculations (30 seconds) */
const SIZE_CACHE_TTL_MS = 30_000;

/** Cached size entries: repository id -> { bytes, expiresAt } */
const sizeCache = new Map<string, { bytes: number; expiresAt: number }>();

/**
 * Calculate the total size of a directory recursively.
 */
async function getDirectorySize(dirPath: string): Promise<number> {
  let totalBytes = 0;

  const entries = await readdir(dirPath, { withFileTypes: true });

  for (const entry of entries) {
    const entryPath = join(dirPath, entry.name);

    if (entry.isDirectory()) {
      totalBytes += await getDirectorySize(entryPath);
    } else if (entry.isFile()) {
      const fileStat = await stat(entryPath);
      totalBytes += fileStat.size;
    }
  }

  return totalBytes;
}

/**
 * Get the on-disk size of a single repository in bytes.
 * Results are cached for 30 seconds to avoid expensive traversals on every push,
 * under the repository's id, so a rename, transfer or storage move keeps them.
 *
 * With arbor-git configured the size is measured on its volume, where the
 * repositories live; a backend error rejects so a storage limit is never
 * checked against the stale local copy (or a guessed 0).
 */
export async function getRepositorySize(
  repositoryId: string,
  { owner, name }: StorageKey,
): Promise<number> {
  const repoPath = getRepositoryPath(owner, name);
  const now = Date.now();

  const cached = sizeCache.get(repositoryId);
  if (cached && cached.expiresAt > now) {
    return cached.bytes;
  }

  const client = getArborGitClient();
  if (isArborGitEnabled() && client) {
    const bytes = await getRepositorySizeViaBackend(client, owner, name);
    sizeCache.set(repositoryId, { bytes, expiresAt: now + SIZE_CACHE_TTL_MS });
    return bytes;
  }

  try {
    const bytes = await getDirectorySize(repoPath);
    sizeCache.set(repositoryId, { bytes, expiresAt: now + SIZE_CACHE_TTL_MS });
    return bytes;
  } catch {
    // Repository doesn't exist on disk yet
    return 0;
  }
}

/**
 * Get the total storage usage for an organization by summing all its repo sizes.
 * Queries the DB for the org's repositories, then calculates disk usage.
 *
 * @param organizationId - Internal organization UUID
 * @param db - Drizzle database client
 */
export async function getOrganizationStorageBytes(
  organizationId: string,
  db: typeof dbPool,
): Promise<number> {
  const repos = await db.query.repositoryTable.findMany({
    where: (table, { eq }) => eq(table.organizationId, organizationId),
    columns: { id: true, slug: true, ownerId: true, storageKey: true },
    with: { owner: { columns: { username: true } } },
  });

  const sizes = await Promise.all(
    repos.map(async (repo) => {
      const storage = await storageKeyFor(repo, db);
      return storage ? getRepositorySize(repo.id, storage) : 0;
    }),
  );

  return sizes.reduce((sum, size) => sum + size, 0);
}

/**
 * Invalidate the size cache for a specific repository.
 * Call after a push completes so the next check reflects the new size.
 */
export function invalidateRepositorySizeCache(repositoryId: string): void {
  sizeCache.delete(repositoryId);
}
