import { relations } from "drizzle-orm";
import {
  boolean,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { repositoryTable } from "./repository.table";
import { userTable } from "./user.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * Product repository grant table.
 *
 * A first-party product (its service user) granted access to one existing
 * workspace repository by an administrator of that repository. An active
 * grant lets the product read the repository and mint short-lived tokens for
 * it, confined to `refPatterns`, so it can push its own branches and open pull
 * requests there. Landing on a branch outside `refPatterns` is only ever
 * possible through the gated merge, and only while `landWhenChecksPass` is on.
 *
 * Revoking keeps the row (with `revokedAt`) as a record of who granted what;
 * granting again reactivates it.
 *
 * No row-level security of its own, like `repository_collaborator`: the
 * repository read policy reads this table, so a policy here that read
 * `repository` back would recurse. It is hidden from the generated API
 * entirely (SmartTag.plugin) and read only through the product grant plugin
 */
export const productRepositoryGrantTable = pgTable(
  "product_repository_grant",
  {
    id: generateDefaultId(),
    repositoryId: uuid()
      .notNull()
      .references(() => repositoryTable.id, { onDelete: "cascade" }),
    // The product's service user
    serviceUserId: uuid()
      .notNull()
      .references(() => userTable.id, { onDelete: "cascade" }),
    // The repository administrator who granted it; kept when they leave
    grantedById: uuid().references(() => userTable.id, {
      onDelete: "set null",
    }),
    // Full-form ref globs the product's minted tokens may write, set from the
    // product's definition at grant time
    refPatterns: text().array().notNull(),
    // Whether the product may land a change on a branch outside refPatterns
    // once every required check passes (and at least one ran)
    landWhenChecksPass: boolean().notNull().default(false),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
    revokedAt: timestamp({
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
  },
  (table) => [
    uniqueIndex().on(table.repositoryId, table.serviceUserId),
    index().on(table.serviceUserId),
  ],
);

export const productRepositoryGrantRelations = relations(
  productRepositoryGrantTable,
  ({ one }) => ({
    repository: one(repositoryTable, {
      fields: [productRepositoryGrantTable.repositoryId],
      references: [repositoryTable.id],
    }),
    serviceUser: one(userTable, {
      fields: [productRepositoryGrantTable.serviceUserId],
      references: [userTable.id],
    }),
  }),
);

export type InsertProductRepositoryGrant = InferInsertModel<
  typeof productRepositoryGrantTable
>;
export type SelectProductRepositoryGrant = InferSelectModel<
  typeof productRepositoryGrantTable
>;
