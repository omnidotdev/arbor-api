import { asc, eq, inArray, lt, sql } from "drizzle-orm";

import { repositoryStorageTaskTable, repositoryTable } from "lib/db/schema";
import { repositoryService } from "lib/git/repository.service";
import { invalidateRepositorySizeCache } from "lib/git/storage.config";

import type { SQL } from "drizzle-orm";
import type { dbPool } from "lib/db/db";
import type { SelectRepositoryStorageTask } from "lib/db/schema";

/**
 * Removing the storage of repositories that are gone (see
 * `repository_storage_task`): recorded before the row goes, run right after,
 * and retried by a sweep until it succeeds. Every step is safe to repeat, so a
 * crash at any point is finished by the next attempt.
 */

type Database = typeof dbPool;

/** Removes the storage kept under a repository id; throws when it cannot */
export type PurgeStorage = (repositoryId: string) => Promise<void>;

const defaultPurge: PurgeStorage = (repositoryId) =>
  repositoryService.purge(repositoryId);

/** First retry delay; each failed attempt doubles it, up to the cap */
const RETRY_BASE_SECONDS = 10 * 60;
const RETRY_CAP_SECONDS = 6 * 60 * 60;

/** Attempts after which every further failure is reported as stuck */
export const STUCK_PURGE_ATTEMPTS = 6;

/** Most records one sweep pass works through */
const SWEEP_BATCH_SIZE = 25;

const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

/** What can be logged about an error: never its message, which can carry values */
const describeError = (err: unknown) => ({
  error: err instanceof Error ? err.name : typeof err,
  code:
    (err as { code?: unknown } | null)?.code ??
    (err as { cause?: { code?: unknown } } | null)?.cause?.code,
});

/**
 * Record that a repository's storage must go once its row has. Recorded before
 * or together with the row's deletion, so a crash in between leaves a record
 * rather than storage nobody knows about. The sweep leaves it alone for its
 * first ten minutes: a storage call that timed out may still be running, and
 * must not put storage back after the purge
 */
export const recordStoragePurge = async (
  db: Pick<Database, "insert">,
  repositoryId: string,
): Promise<void> => {
  await db
    .insert(repositoryStorageTaskTable)
    .values({ repositoryId })
    .onConflictDoNothing();
};

/** Record the same for many repositories at once (see `recordStoragePurge`) */
export const recordStoragePurges = async (
  db: Pick<Database, "insert">,
  repositoryIds: string[],
): Promise<void> => {
  if (repositoryIds.length === 0) return;
  await db
    .insert(repositoryStorageTaskTable)
    .values(repositoryIds.map((repositoryId) => ({ repositoryId })))
    .onConflictDoNothing();
};

/**
 * Whether the repository is still there. Row security is switched off for the
 * read, which makes Postgres raise if a policy would hide the row, so a live
 * repository is never taken for a deleted one
 */
const repositoryExists = (db: Database, repositoryId: string) =>
  db.transaction(async (tx) => {
    await tx.execute(sql`set local row_security = off`);
    const rows = await tx
      .select({ id: repositoryTable.id })
      .from(repositoryTable)
      .where(eq(repositoryTable.id, repositoryId));
    return rows.length > 0;
  });

/**
 * Claim records: each claim starts a lease, so replicas sweeping at once never
 * work on the same one
 */
const claim = (
  db: Database,
  where: SQL | undefined,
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
          // Longest waiting first, so one that keeps failing starves no other
          .orderBy(asc(repositoryStorageTaskTable.lastAttemptAt))
          .limit(SWEEP_BATCH_SIZE)
          .for("update", { skipLocked: true }),
      ),
    )
    .returning();

/** Due again: 10 minutes after the last attempt, then 20, 40, up to 6 hours */
const due = () =>
  lt(
    repositoryStorageTaskTable.lastAttemptAt,
    sql`now() - make_interval(secs => least(${RETRY_BASE_SECONDS} * power(2, greatest(${repositoryStorageTaskTable.attempts} - 1, 0)), ${RETRY_CAP_SECONDS}))`,
  );

const forget = (db: Database, id: string) =>
  db
    .delete(repositoryStorageTaskTable)
    .where(eq(repositoryStorageTaskTable.id, id));

/**
 * Remove a claimed record's storage, unless its repository still exists. An id
 * is never used twice, so a repository found gone stays gone
 * @returns Whether the storage was removed
 */
const runPurge = async (
  db: Database,
  task: SelectRepositoryStorageTask,
  purge: PurgeStorage,
  ifAlive: "keep-record" | "forget-record",
): Promise<boolean> => {
  try {
    if (await repositoryExists(db, task.repositoryId)) {
      if (ifAlive === "forget-record") await forget(db, task.id);
      return false;
    }
    await purge(task.repositoryId);
    invalidateRepositorySizeCache(task.repositoryId);
    await forget(db, task.id);
    return true;
  } catch (err) {
    console.warn(
      `[Storage] Could not remove storage of deleted repository ${task.repositoryId}, will retry`,
      { attempts: task.attempts, ...describeError(err) },
    );
    // A stable, structured line for log alerting: deleted data that keeps
    // failing to go needs a person
    if (task.attempts >= STUCK_PURGE_ATTEMPTS) {
      console.error(
        JSON.stringify({
          type: "storage_task_stuck",
          repositoryId: task.repositoryId,
          attempts: task.attempts,
          ...describeError(err),
          timestamp: new Date().toISOString(),
        }),
      );
    }
    return false;
  }
};

/**
 * Remove a just-deleted repository's storage now rather than at the next sweep.
 * Never throws: whatever is left, its record included, is the sweep's
 */
export const purgeDeletedRepository = async (
  db: Database,
  repositoryId: string,
  purge: PurgeStorage = defaultPurge,
): Promise<void> => {
  try {
    const tasks = await claim(
      db,
      eq(repositoryStorageTaskTable.repositoryId, repositoryId),
    );
    for (const task of tasks) await runPurge(db, task, purge, "keep-record");
  } catch (err) {
    console.warn(
      "[Storage] Could not start removing a deleted repository's storage, will retry",
      describeError(err),
    );
  }
};

/**
 * Work through the records that are due. A record whose repository still
 * exists is dropped: its deletion never went through
 * @returns How many repositories' storage was removed
 */
export const sweepStoragePurges = async (
  db: Database,
  purge: PurgeStorage = defaultPurge,
): Promise<number> => {
  let removed = 0;
  for (const task of await claim(db, due()))
    if (await runPurge(db, task, purge, "forget-record")) removed++;
  return removed;
};

/**
 * Sweep now and then on an interval, in process, on every replica. A failed
 * pass is logged and retried on the next tick, a tick never starts while the
 * previous pass still runs, and the timer never holds the process open
 * @returns A function that stops the sweep
 */
export const startStoragePurgeSweep = (
  sweep: () => Promise<number>,
  intervalMs: number = SWEEP_INTERVAL_MS,
): (() => void) => {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const removed = await sweep();
      if (removed)
        console.info(
          `[Storage] Removed storage of ${removed} deleted repositories`,
        );
    } catch (err) {
      console.warn("[Storage] Purge sweep failed:", describeError(err));
    } finally {
      running = false;
    }
  };

  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();

  return () => clearInterval(timer);
};
