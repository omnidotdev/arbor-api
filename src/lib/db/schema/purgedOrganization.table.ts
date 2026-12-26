import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

import type { InferSelectModel } from "drizzle-orm";

/**
 * Purged organization: an identity provider organization whose workspace was
 * deleted for good (`organization.deleted`, see `lib/idp/deletion`).
 *
 * The identity provider sends that event once the organization is gone, so a
 * claim naming it afterwards is stale (a token minted before the deletion, or
 * a retried request). Without this record, the first such claim would quietly
 * re-create an empty workspace row under the deleted id. Workspace creation
 * refuses an id listed here. Ids only, written by the server only
 */
export const purgedOrganizationTable = pgTable("purged_organization", {
  idpOrganizationId: text().primaryKey(),
  purgedAt: timestamp({ precision: 6, mode: "string", withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type SelectPurgedOrganization = InferSelectModel<
  typeof purgedOrganizationTable
>;
