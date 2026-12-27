import { index, integer, pgTable, timestamp, uuid } from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * Git storage that still has to be removed, by repository id.
 *
 * A repository's row lives in Postgres and its bare repository on a volume (or
 * in arbor-git), so the two cannot change atomically. A row that is about to
 * go, or whose storage could not be set up, leaves a record here, and
 * `lib/repository/storagePurge` removes `_id/<repositoryId>.git` once the row
 * is gone, retrying until it succeeds.
 *
 * Only ever an id, never a path: an id belongs to one repository for good, so
 * the record cannot come to mean another repository's storage.
 *
 * Deliberately no foreign key to `repository`, whose row is gone by the time
 * the record is read. Written and read by the server only (hidden from GraphQL
 * in `SmartTag.plugin.ts`)
 */
export const repositoryStorageTaskTable = pgTable(
  "repository_storage_task",
  {
    id: generateDefaultId(),
    repositoryId: uuid().notNull().unique(),
    // How many attempts were made, and when the last one started
    attempts: integer().notNull().default(0),
    // Starts as the time of recording, so the first retry waits its turn
    lastAttemptAt: timestamp({
      precision: 6,
      mode: "string",
      withTimezone: true,
    })
      .notNull()
      .defaultNow(),
    createdAt: generateDefaultDate(),
  },
  (table) => [index().on(table.lastAttemptAt)],
);

export type InsertRepositoryStorageTask = InferInsertModel<
  typeof repositoryStorageTaskTable
>;
export type SelectRepositoryStorageTask = InferSelectModel<
  typeof repositoryStorageTaskTable
>;
