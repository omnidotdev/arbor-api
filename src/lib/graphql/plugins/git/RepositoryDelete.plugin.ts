import { EXPORTABLE } from "graphile-export";
import { context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import { deleteLegacyRepositoryStorage } from "lib/git";
import describeError from "lib/logging/describeError";
import {
  purgeDeletedRepository,
  recordStoragePurge,
} from "lib/repository/storagePurge";

import type { dbPool } from "lib/db/db";
import type { Step } from "postgraphile/grafast";
import type { PlanWrapperFn } from "postgraphile/utils";

/** Record a removal; the sweep or an operator can finish what is not recorded */
const recordRemoval = async (rowId: string, db: typeof dbPool) => {
  try {
    await recordStoragePurge(db, rowId);
  } catch (error) {
    console.error(
      "[Git] Failed to record a storage removal:",
      describeError(error),
    );
  }
};

/**
 * Remove a repository's on-disk git storage on delete.
 *
 * The deleteRepository mutation removes the database row (cascading to related
 * tables) and the search index entry, but leaves the bare repository orphaned
 * on disk. Before the row goes, the removal is recorded and storage still kept
 * under the owner and slug is removed, since only the row says where that is.
 * After it has gone, storage kept under the repository's id is removed, so a
 * deletion that fails never costs a live repository its storage. That runs for
 * every repository: one may be moved to its id while it is being deleted.
 *
 * Storage-cleanup failures are logged server-side and never fail the mutation;
 * the recorded removal is retried.
 */
const removeStorageOnDelete = (): PlanWrapperFn =>
  EXPORTABLE(
    (
      context,
      sideEffect,
      deleteLegacyRepositoryStorage,
      recordRemoval,
      purgeDeletedRepository,
    ): PlanWrapperFn =>
      (plan, _, fieldArgs) => {
        const $rowId = fieldArgs.getRaw([
          "input",
          "rowId",
        ]) as unknown as Step<string>;
        const $db = context().get("db");

        sideEffect([$rowId, $db], async ([rowId, db]) => {
          await recordRemoval(rowId, db);
          await deleteLegacyRepositoryStorage(rowId, db);
        });

        const $deleted = plan();

        // Side effects run in the order they are planned, so the row is gone
        sideEffect([$rowId, $db], async ([rowId, db]) => {
          await purgeDeletedRepository(db, rowId);
        });

        return $deleted;
      },
    [
      context,
      sideEffect,
      deleteLegacyRepositoryStorage,
      recordRemoval,
      purgeDeletedRepository,
    ],
  );

/**
 * Storage cleanup plugin for repositories.
 * Removes the on-disk bare repository when a repository is deleted.
 */
const RepositoryDeletePlugin = wrapPlans({
  Mutation: {
    deleteRepository: removeStorageOnDelete(),
  },
});

export default RepositoryDeletePlugin;
