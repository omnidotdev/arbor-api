import { asc, eq, sql } from "drizzle-orm";

import { repositoryTable, userTable } from "lib/db/schema";
import { repositoryService } from "lib/git/repository.service";
import { idStorageKey, legacyStorageKey } from "lib/git/storageKey";
import {
  describeError,
  inDeletionTransaction,
} from "lib/idp/deletionTransaction";

import type { StorageMoveOutcome } from "lib/git/grpcClient";
import type { StorageKey } from "lib/git/storageKey";
import type { Database, Transaction } from "lib/idp/deletionTransaction";

/**
 * Moving existing repositories from `{owner}/{slug}.git` to `_id/<id>.git`,
 * and back. Run by `src/scripts/migrateStorageToIds.ts`.
 *
 * Each repository is moved on its own: its row is locked, its storage moves,
 * and `storage_key` changes in that same transaction. The two cannot commit
 * together, but every way it can stop half way is finished by running it
 * again.
 *
 * That rests on one rule: storage at an id path always belongs to that
 * repository, while storage at an owner path may be a leftover of another one.
 * So to the id, the storage moves first, and storage found only there counts as
 * moved. Back to the owner, the row changes first, and storage at the owner
 * path is never adopted for a row that says it is elsewhere.
 */

/** `to-id`: owner path to id path. `to-owner`: back again */
type MigrationDirection = "to-id" | "to-owner";

/** Moves storage, or says what a move would do; throws when it cannot tell */
type MoveStorage = (
  from: StorageKey,
  to: StorageKey,
  options: { dryRun: boolean },
) => Promise<StorageMoveOutcome>;

export interface MigrationResult {
  repositoryId: string;
  /** Clone path, `{owner}/{slug}` */
  clonePath: string;
  from: string;
  to: string;
  outcome:
    | StorageMoveOutcome
    /** The row already says the storage is at the target, and it is */
    | "done"
    /** The row already says so, but there is no storage there */
    | "storage-missing"
    /**
     * The row says the storage is under its id, but there is none, while the
     * owner path has some. It may be another repository's, so it is not adopted
     */
    | "not-adopted"
    /** The owner's username cannot name a storage directory */
    | "invalid-owner"
    /** The repository was deleted meanwhile */
    | "gone"
    /** Storage or the database did not answer; nothing is known to be wrong */
    | "failed";
  /** Name and code of the error behind `failed`, never its text */
  error?: ReturnType<typeof describeFailure>;
}

/** gRPC status codes are numbers, which the shared description leaves out */
const describeFailure = (err: unknown) => ({
  ...describeError(err),
  status:
    typeof (err as { code?: unknown })?.code === "number"
      ? (err as { code: number }).code
      : undefined,
});

/**
 * The arbor-git in use has no `MoveRepositoryStorage` yet
 * @knipignore used by the migration script
 */
export class StorageMoveUnsupportedError extends Error {
  override name = "StorageMoveUnsupportedError";
}

const GRPC_UNIMPLEMENTED = 12;

/** Outcomes that leave nothing to do or to look into */
const SETTLED: ReadonlySet<MigrationResult["outcome"]> = new Set([
  "moved",
  "already-moved",
  "done",
  "gone",
]);

/**
 * Results a person has to look at, or run the migration again for
 * @knipignore used by the migration script
 */
export const unsettled = (results: MigrationResult[]): MigrationResult[] =>
  results.filter(({ outcome }) => !SETTLED.has(outcome));

export interface MigrationOptions {
  direction: MigrationDirection;
  apply: boolean;
  move?: MoveStorage;
  /** Tries per repository while it is busy or storage does not answer */
  attempts?: number;
  retryDelayMs?: number;
}

const pathOf = ({ owner, name }: StorageKey) => `${owner}/${name}.git`;

/** Storage moves back only after its row says so, in a transaction of its own */
type Step = MigrationResult | "row-changed";

const moveOne = async (
  tx: Transaction,
  repositoryId: string,
  { direction, apply, move }: Required<MigrationOptions>,
): Promise<Step> => {
  // The row first, held until this transaction ends. A deletion waits for it,
  // and so do a rename and a transfer, which read `storage_key` again once they
  // hold the row. The owner is read after, so a transfer that just committed is
  // seen whole
  const lock = tx
    .select({
      slug: repositoryTable.slug,
      ownerId: repositoryTable.ownerId,
      storageKey: repositoryTable.storageKey,
    })
    .from(repositoryTable)
    .where(eq(repositoryTable.id, repositoryId));
  const [repository] = await (apply ? lock.for("update") : lock);
  if (!repository)
    return { repositoryId, clonePath: "", from: "", to: "", outcome: "gone" };
  const [owner] = await tx
    .select({ username: userTable.username })
    .from(userTable)
    .where(eq(userTable.id, repository.ownerId));

  const byOwner = legacyStorageKey(owner?.username, repository.slug);
  const clonePath = `${owner?.username ?? "?"}/${repository.slug}`;
  if (!byOwner)
    return {
      repositoryId,
      clonePath,
      from: "",
      to: "",
      outcome: "invalid-owner",
    };
  const byId = idStorageKey(repositoryId);
  const [from, to] = direction === "to-id" ? [byOwner, byId] : [byId, byOwner];
  const result = {
    repositoryId,
    clonePath,
    from: pathOf(from),
    to: pathOf(to),
  };
  const recordAt = (storageKey: string | null) =>
    tx
      .update(repositoryTable)
      .set({ storageKey })
      .where(eq(repositoryTable.id, repositoryId));
  const keyed = repository.storageKey !== null;

  if (direction === "to-id") {
    if (keyed) {
      // Nothing to move, whatever is at the owner path is not this
      // repository's. Only check that the storage is where the row says
      const found = await move(from, to, { dryRun: true });
      const there = found === "already-moved" || found === "both-exist";
      return { ...result, outcome: there ? "done" : "storage-missing" };
    }
    const outcome = await move(from, to, { dryRun: !apply });
    if (apply && (outcome === "moved" || outcome === "already-moved"))
      await recordAt(repositoryId);
    return { ...result, outcome };
  }

  const found = await move(from, to, { dryRun: true });
  if (keyed) {
    if (found === "already-moved") return { ...result, outcome: "not-adopted" };
    if (!apply || found !== "moved") return { ...result, outcome: found };
    await recordAt(null);
    return "row-changed";
  }
  // The row says the owner path. Storage only under the id is a move, in either
  // direction, that stopped half way
  if (found === "already-moved") return { ...result, outcome: "done" };
  if (found === "source-missing")
    return { ...result, outcome: "storage-missing" };
  if (!apply || found !== "moved") return { ...result, outcome: found };
  const outcome = await move(from, to, { dryRun: false });
  // Still in use: say where it is, so it is served until the next try
  if (outcome === "busy") await recordAt(repositoryId);
  return { ...result, outcome };
};

/**
 * Move every repository's storage in one direction, or say what that would do
 * when `apply` is off. A repository that cannot be moved is reported and left
 * as it is, and the rest go on
 */
export const migrateStorage = async (
  db: Database,
  options: MigrationOptions,
  onResult: (result: MigrationResult) => void = () => {},
): Promise<MigrationResult[]> => {
  const settings: Required<MigrationOptions> = {
    move: (from, to, moveOptions) =>
      repositoryService.moveStorage(from, to, moveOptions),
    attempts: 5,
    retryDelayMs: 1_000,
    ...options,
  };

  const rows = await inDeletionTransaction(db, (tx) =>
    tx
      .select({ id: repositoryTable.id })
      .from(repositoryTable)
      .orderBy(asc(repositoryTable.createdAt), asc(repositoryTable.id)),
  );

  const results: MigrationResult[] = [];
  for (const { id } of rows) {
    let result: MigrationResult | undefined;
    for (let attempt = 1; attempt <= settings.attempts; attempt++) {
      if (attempt > 1) await Bun.sleep(settings.retryDelayMs);
      try {
        // Raises rather than skip a repository row security would hide
        const step = () =>
          inDeletionTransaction(db, (tx) => moveOne(tx, id, settings));
        let next = await step();
        if (next === "row-changed") next = await step();
        // Only when something else set the row back in between
        if (next === "row-changed") throw new Error("the row keeps changing");
        result = next;
      } catch (err) {
        if (describeFailure(err).status === GRPC_UNIMPLEMENTED)
          throw new StorageMoveUnsupportedError();
        // The storage may have moved without its row saying so, or the other
        // way around. Trying again finds that and finishes it
        result = {
          repositoryId: id,
          clonePath: "",
          from: "",
          to: "",
          outcome: "failed",
          error: describeFailure(err),
        };
      }
      if (result.outcome !== "failed" && result.outcome !== "busy") break;
    }
    if (result) {
      results.push(result);
      onResult(result);
    }
  }

  return results;
};

/**
 * Check every repository once more, from scratch: its row says it is at the
 * target of this direction, and its storage is there
 * @returns The repositories for which that is not so
 * @knipignore used by the migration script
 */
export const verifyStorage = async (
  db: Database,
  options: Omit<MigrationOptions, "apply">,
): Promise<MigrationResult[]> =>
  (await migrateStorage(db, { ...options, apply: false })).filter(
    ({ outcome }) => outcome !== "done" && outcome !== "gone",
  );

/**
 * How many repositories are recorded at each kind of path
 * @knipignore used by the migration script
 */
export const countStorage = async (
  db: Database,
): Promise<{ byId: number; byOwner: number }> => {
  const [row] = await inDeletionTransaction(db, (tx) =>
    tx
      .select({
        byId: sql<number>`count(${repositoryTable.storageKey})::int`,
        total: sql<number>`count(*)::int`,
      })
      .from(repositoryTable),
  );
  return { byId: row!.byId, byOwner: row!.total - row!.byId };
};
