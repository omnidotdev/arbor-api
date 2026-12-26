import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * Git storage work a deletion still has to finish.
 *
 * A repository's row lives in Postgres and its bare repository on a volume
 * (or in arbor-git), so the two cannot change atomically. The transaction that
 * changes a repository's row records the storage work here, the work runs
 * after commit, and the record is deleted once it is done. Work that fails is
 * retried by `startRepositoryStorageTaskSweep` until it succeeds, so it is
 * never left half done.
 *
 * - `purge`: the repository was deleted; remove `{storageOwner}/{slug}.git`
 *   and its search document
 * - `move`: the repository's owner path changed (a deleted account's
 *   placeholder took a fixed name); move `{storageOwner}/{slug}.git` to
 *   `{targetOwner}/{slug}.git`. A later move of the same repository
 *   retargets the pending one, keeping the old target in
 *   `previousTargetOwner`, since storage may already be there
 *
 * Deliberately no foreign key to `repository`: a purged repository's row is
 * gone by the time its record is read. Written and read by the server only
 * (hidden from GraphQL in `SmartTag.plugin.ts`)
 */
export const repositoryStorageTaskTable = pgTable(
  "repository_storage_task",
  {
    id: generateDefaultId(),
    repositoryId: uuid().notNull(),
    // `purge` or `move` (validated in app code, not a pgEnum)
    kind: text().notNull(),
    // Where the storage is: `{storageOwner}/{slug}.git`
    storageOwner: text().notNull(),
    slug: text().notNull(),
    // Where a move puts it; null for a purge
    targetOwner: text(),
    // Where a move pointed before it was retargeted, which may hold the
    // storage if that earlier move got there; null otherwise
    previousTargetOwner: text(),
    // How many attempts were made, and when the last one started
    attempts: integer().notNull().default(0),
    lastAttemptAt: timestamp({
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.repositoryId, table.kind),
    index().on(table.lastAttemptAt),
  ],
);

export type InsertRepositoryStorageTask = InferInsertModel<
  typeof repositoryStorageTaskTable
>;
export type SelectRepositoryStorageTask = InferSelectModel<
  typeof repositoryStorageTaskTable
>;
