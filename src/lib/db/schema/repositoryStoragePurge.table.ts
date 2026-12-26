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
 * Git storage still to be removed for a deleted repository.
 *
 * A repository's row and its git storage cannot be deleted atomically: the row
 * lives in Postgres, the bare repository on a volume (or in arbor-git). So the
 * transaction that deletes a repository's row records its storage path here,
 * and the storage is removed after commit, then this row with it. A removal
 * that fails is retried by `startRepositoryStoragePurgeSweep` until it
 * succeeds, so deleted git data is never left behind for good.
 *
 * Deliberately no foreign key to `repository`: the repository row is gone by
 * the time this one is read. Written and read by the server only (hidden from
 * GraphQL in `SmartTag.plugin.ts`)
 */
export const repositoryStoragePurgeTable = pgTable(
  "repository_storage_purge",
  {
    id: generateDefaultId(),
    // The deleted repository's id, for its search document
    repositoryId: uuid().notNull(),
    // Its storage path, `{storageOwner}/{slug}.git` (see `resolveStorageOwner`)
    storageOwner: text().notNull(),
    slug: text().notNull(),
    // How many removals have been tried, and when the last one started
    attempts: integer().notNull().default(0),
    lastAttemptAt: timestamp({
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.repositoryId),
    index().on(table.lastAttemptAt),
  ],
);

export type InsertRepositoryStoragePurge = InferInsertModel<
  typeof repositoryStoragePurgeTable
>;
export type SelectRepositoryStoragePurge = InferSelectModel<
  typeof repositoryStoragePurgeTable
>;
