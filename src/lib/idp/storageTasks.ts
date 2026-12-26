import { and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";

import {
  repositoryStorageTaskTable,
  repositoryTable,
  userTable,
} from "lib/db/schema";
import { repositoryService } from "lib/git/repository.service";
import { invalidateRepositorySizeCache } from "lib/git/storage.config";
import { arborIndexes, search } from "lib/search/client";
import { describeError, inDeletionTransaction } from "./deletionTransaction";

import type { SQL } from "drizzle-orm";
import type { SelectRepositoryStorageTask } from "lib/db/schema";
import type { Database, Transaction } from "./deletionTransaction";

/**
 * Git storage work left over from deletions (see `repository_storage_task`):
 * recorded in the transaction that changes the rows, run right after commit,
 * and retried by a sweep until it succeeds. Every step is safe to repeat, so
 * a crash or a failure at any point is finished by the next attempt.
 */

/** How storage work is carried out; seams for tests */
export interface StorageTaskDeps {
  /** Make sure `{owner}/{slug}.git` is gone; throws when it could not be removed */
  purgeStorage: (owner: string, slug: string) => Promise<void>;
  /**
   * Make sure storage is at `{newOwner}/{slug}.git`, moving it from
   * `{owner}/{slug}.git`; throws when it could not be moved
   * @returns Whether storage now sits at the new path
   */
  moveStorage: (
    owner: string,
    slug: string,
    newOwner: string,
  ) => Promise<boolean>;
  /**
   * Remove a repository's search documents (the repository and its pull
   * requests), waiting until the search engine has applied it; throws on
   * failure
   */
  unindex: (repositoryId: string) => Promise<void>;
}

/** How long a search deletion may take before it counts as failed */
const SEARCH_TASK_TIMEOUT_MS = 30_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Remove a repository's search documents and wait for both deletions */
const unindexRepository = async (repositoryId: string) => {
  if (!search) return;
  // Interpolated into a filter, so only a plain id is accepted
  if (!UUID.test(repositoryId)) throw new Error("Invalid repository id");

  const tasks = await Promise.all([
    search.deleteDocuments(arborIndexes.repositories.name, [repositoryId]),
    search.raw
      .index(arborIndexes.issues.name)
      .deleteDocuments({ filter: `repo_id = "${repositoryId}"` }),
  ]);

  for (const task of tasks) {
    const finished = await search.waitForTask(
      task.taskUid,
      SEARCH_TASK_TIMEOUT_MS,
    );
    if (finished.status !== "succeeded") {
      throw new Error(`Search deletion ${finished.status}`);
    }
  }
};

export const defaultStorageTaskDeps: StorageTaskDeps = {
  purgeStorage: (owner, slug) => repositoryService.purge(owner, slug),
  moveStorage: (owner, slug, newOwner) =>
    repositoryService.moveStorage(owner, slug, newOwner),
  unindex: unindexRepository,
};

/** A repository's storage path, as a deletion reads it before changing rows */
export interface RepositoryStorage {
  repositoryId: string;
  slug: string;
  storageOwner: string;
}

/**
 * Lock repositories (by id) and read their storage paths. Every deletion
 * takes repositories before any workspace row: an account deletion locks the
 * user, then its repositories, and a redirect it writes then holds their
 * workspace; a workspace deletion locks the repositories, then the workspace
 */
export const lockRepositories = (
  tx: Transaction,
  where: SQL | undefined,
): Promise<(RepositoryStorage & { organizationId: string | null })[]> =>
  tx
    .select({
      repositoryId: repositoryTable.id,
      slug: repositoryTable.slug,
      storageOwner: userTable.username,
      organizationId: repositoryTable.organizationId,
    })
    .from(repositoryTable)
    .innerJoin(userTable, eq(userTable.id, repositoryTable.ownerId))
    .where(where)
    .orderBy(asc(repositoryTable.id))
    .for("update", { of: repositoryTable });

/** Record that deleted repositories' storage must be removed */
export const recordStoragePurges = async (
  tx: Transaction,
  repositories: RepositoryStorage[],
) => {
  if (repositories.length === 0) return;

  await tx
    .insert(repositoryStorageTaskTable)
    .values(
      repositories.map(({ repositoryId, slug, storageOwner }) => ({
        repositoryId,
        kind: "purge",
        storageOwner,
        slug,
      })),
    )
    .onConflictDoNothing();
};

/** Record that repositories' storage must move to a new owner path */
export const recordStorageMoves = async (
  tx: Transaction,
  repositories: RepositoryStorage[],
  targetOwner: string,
) => {
  if (repositories.length === 0) return;

  await tx
    .insert(repositoryStorageTaskTable)
    .values(
      repositories.map(({ repositoryId, slug, storageOwner }) => ({
        repositoryId,
        kind: "move",
        storageOwner,
        slug,
        targetOwner,
      })),
    )
    .onConflictDoNothing();
};

/** First retry delay; each failed attempt doubles it, up to the cap */
const RETRY_BASE_SECONDS = 10 * 60;
const RETRY_CAP_SECONDS = 6 * 60 * 60;

/** Attempts after which a task is reported as stuck on every further attempt */
export const STUCK_TASK_ATTEMPTS = 6;

/**
 * A task no other replica is working on and due for another attempt: never
 * tried, or tried long enough ago. The wait doubles with each attempt (10
 * minutes, 20, 40, up to 6 hours), so a task that keeps failing backs off
 * instead of crowding out the rest. Measured on the database clock, the same
 * one that stamped the claim
 */
const claimable = () =>
  or(
    isNull(repositoryStorageTaskTable.lastAttemptAt),
    lt(
      repositoryStorageTaskTable.lastAttemptAt,
      sql`now() - make_interval(secs => least(${RETRY_BASE_SECONDS} * power(2, greatest(${repositoryStorageTaskTable.attempts} - 1, 0)), ${RETRY_CAP_SECONDS}))`,
    ),
  );

/**
 * Claim tasks: each claim starts a lease, so replicas running the sweep at
 * once never work on the same one
 */
const claimTasks = (
  db: Database,
  where: SQL | undefined,
  limit: number,
): Promise<SelectRepositoryStorageTask[]> =>
  db
    .update(repositoryStorageTaskTable)
    .set({
      attempts: sql`${repositoryStorageTaskTable.attempts} + 1`,
      lastAttemptAt: sql`now()`,
    })
    .where(
      inArray(
        repositoryStorageTaskTable.id,
        db
          .select({ id: repositoryStorageTaskTable.id })
          .from(repositoryStorageTaskTable)
          .where(where)
          // Untried tasks first, then the longest waiting, so tasks that keep
          // failing never starve new ones
          .orderBy(
            sql`${repositoryStorageTaskTable.lastAttemptAt} asc nulls first`,
            asc(repositoryStorageTaskTable.createdAt),
          )
          .limit(limit)
          .for("update", { skipLocked: true }),
      ),
    )
    .returning();

/** Whether a live repository resolves to `{owner}/{slug}` and so owns that storage */
const pathInUse = async (db: Database, owner: string, slug: string) => {
  const rows = await inDeletionTransaction(db, (tx) =>
    tx
      .select({ id: repositoryTable.id })
      .from(repositoryTable)
      .innerJoin(userTable, eq(userTable.id, repositoryTable.ownerId))
      .where(and(eq(userTable.username, owner), eq(repositoryTable.slug, slug)))
      .limit(1),
  );
  return rows.length > 0;
};

/** Remove storage at a path unless a live repository has taken it since */
const purgePath = async (
  db: Database,
  owner: string,
  slug: string,
  deps: StorageTaskDeps,
) => {
  if (await pathInUse(db, owner, slug)) {
    console.warn(
      "[IDP Deletion] Storage of a deleted repository now belongs to another repository, left in place",
    );
    return;
  }
  await deps.purgeStorage(owner, slug);
};

const deleteTask = (db: Database, id: string) =>
  db
    .delete(repositoryStorageTaskTable)
    .where(eq(repositoryStorageTaskTable.id, id));

/**
 * Remove a deleted repository's storage and search document. A move still
 * pending for it is moot, so storage at either of its paths goes too
 */
const runPurge = async (
  db: Database,
  task: SelectRepositoryStorageTask,
  deps: StorageTaskDeps,
) => {
  await purgePath(db, task.storageOwner, task.slug, deps);

  const moves = await db
    .select()
    .from(repositoryStorageTaskTable)
    .where(
      and(
        eq(repositoryStorageTaskTable.repositoryId, task.repositoryId),
        eq(repositoryStorageTaskTable.kind, "move"),
      ),
    );
  for (const move of moves) {
    await purgePath(db, move.storageOwner, move.slug, deps);
    if (move.targetOwner)
      await purgePath(db, move.targetOwner, move.slug, deps);
    await deleteTask(db, move.id);
  }

  await deps.unindex(task.repositoryId);
  await deleteTask(db, task.id);
};

/** Move a repository's storage to its new owner path */
const runMove = async (
  db: Database,
  task: SelectRepositoryStorageTask,
  deps: StorageTaskDeps,
) => {
  const targetOwner = task.targetOwner;
  if (!targetOwner) {
    await deleteTask(db, task.id);
    return;
  }

  const [repository] = await db
    .select({ id: repositoryTable.id })
    .from(repositoryTable)
    .where(eq(repositoryTable.id, task.repositoryId));

  // Deleted before its storage moved, so nothing will ever read it: remove
  // it from wherever it is
  if (!repository) {
    await purgePath(db, task.storageOwner, task.slug, deps);
    await purgePath(db, targetOwner, task.slug, deps);
    await deleteTask(db, task.id);
    return;
  }

  const present = await deps.moveStorage(
    task.storageOwner,
    task.slug,
    targetOwner,
  );
  if (!present) {
    console.warn(
      `[IDP Deletion] Repository ${task.repositoryId} had no storage to move`,
    );
  }
  invalidateRepositorySizeCache(task.storageOwner, task.slug);
  await deleteTask(db, task.id);
};

/** Work through claimed tasks; returns how many finished and how many are left */
const runClaimed = async (
  db: Database,
  claimed: SelectRepositoryStorageTask[],
  deps: StorageTaskDeps,
): Promise<{ done: number; pending: number }> => {
  let done = 0;

  // Moves first, so a purge that follows sees whatever they left
  const ordered = [...claimed].sort(
    (a, b) => Number(a.kind === "purge") - Number(b.kind === "purge"),
  );

  for (const task of ordered) {
    try {
      if (task.kind === "purge") await runPurge(db, task, deps);
      else await runMove(db, task, deps);
      done++;
    } catch (err) {
      console.warn(
        `[IDP Deletion] Could not ${task.kind} storage of repository ${task.repositoryId}, will retry`,
        { attempts: task.attempts, ...describeError(err) },
      );
      // A stable, structured line for log alerting: deleted data that keeps
      // failing to go needs a person
      if (task.attempts >= STUCK_TASK_ATTEMPTS) {
        console.error(
          JSON.stringify({
            type: "storage_task_stuck",
            kind: task.kind,
            repositoryId: task.repositoryId,
            attempts: task.attempts,
            ...describeError(err),
            timestamp: new Date().toISOString(),
          }),
        );
      }
    }
  }

  return { done, pending: claimed.length - done };
};

/** Most storage tasks run inline after a deletion; the sweep does the rest */
const INLINE_TASK_LIMIT = 50;

/**
 * Run the storage tasks just recorded for these repositories, up to a bound
 * @returns How many finished, and how many the sweep still has to run
 */
export const runStorageTasks = async (
  db: Database,
  repositoryIds: string[],
  deps: StorageTaskDeps = defaultStorageTaskDeps,
): Promise<{ done: number; pending: number }> => {
  if (repositoryIds.length === 0) return { done: 0, pending: 0 };

  const ids = repositoryIds.slice(0, INLINE_TASK_LIMIT);
  const claimed = await claimTasks(
    db,
    and(inArray(repositoryStorageTaskTable.repositoryId, ids), claimable()),
    ids.length * 2,
  );
  const { done } = await runClaimed(db, claimed, deps);

  const [left] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(repositoryStorageTaskTable)
    .where(inArray(repositoryStorageTaskTable.repositoryId, repositoryIds));

  return { done, pending: left?.count ?? 0 };
};

/** Storage tasks left for these repositories, for the sweep to run */
export const pendingStorageTasks = async (
  db: Database,
  repositoryIds: string[],
): Promise<{ done: number; pending: number }> => {
  if (repositoryIds.length === 0) return { done: 0, pending: 0 };
  const [left] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(repositoryStorageTaskTable)
    .where(inArray(repositoryStorageTaskTable.repositoryId, repositoryIds));
  return { done: 0, pending: left?.count ?? 0 };
};

/** Most storage tasks one sweep pass works through */
const SWEEP_BATCH_SIZE = 25;

/**
 * Retry storage tasks left over from deletions: up to a batch per pass,
 * oldest first, each one at most once per lease
 * @returns How many tasks finished
 */
export const sweepRepositoryStorageTasks = async (
  db: Database,
  deps: StorageTaskDeps = defaultStorageTaskDeps,
): Promise<number> => {
  const claimed = await claimTasks(db, claimable(), SWEEP_BATCH_SIZE);
  const { done } = await runClaimed(db, claimed, deps);

  return done;
};

/** How often leftover storage tasks are retried */
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Retry leftover storage tasks now and then on an interval, in process. Every
 * replica runs it; claims keep them from working on the same task. A failed
 * pass is logged and retried on the next tick, a tick never starts while the
 * previous pass still runs, and the timer never holds the process open
 * @returns A function that stops the sweep
 */
export const startRepositoryStorageTaskSweep = (
  sweep: () => Promise<number>,
  intervalMs: number = SWEEP_INTERVAL_MS,
): (() => void) => {
  // A pass that outlasts the interval is not joined by another one
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const count = await sweep();
      if (count) console.info(`[IDP Deletion] Finished ${count} storage tasks`);
    } catch (err) {
      console.warn(
        "[IDP Deletion] Storage task sweep failed:",
        describeError(err),
      );
    } finally {
      running = false;
    }
  };

  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();

  return () => clearInterval(timer);
};

/**
 * Whether storage work is still pending at `{owner}/{slug}`: a deleted
 * repository's storage not yet removed, or a moved one's not yet gone from
 * its old path. A new repository must not be created there until it is done,
 * or it could inherit the old history
 */
export const storagePathPending = async (
  db: Pick<Database, "select">,
  owner: string,
  slug: string,
): Promise<boolean> => {
  const rows = await db
    .select({ id: repositoryStorageTaskTable.id })
    .from(repositoryStorageTaskTable)
    .where(
      and(
        eq(repositoryStorageTaskTable.slug, slug),
        or(
          eq(repositoryStorageTaskTable.storageOwner, owner),
          eq(repositoryStorageTaskTable.targetOwner, owner),
        ),
      ),
    )
    .limit(1);
  return rows.length > 0;
};
