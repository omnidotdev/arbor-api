import { relations } from "drizzle-orm";
import {
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { repositoryTable } from "./repository.table";
import { organizationVisible, readPolicies } from "./rowLevelSecurity";
import { userTable } from "./user.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * Organization table.
 *
 * Organization identity (name, slug) is owned by Gatekeeper (IDP).
 * Apps resolve org name/slug from JWT claims, not DB.
 * This table stores only app-specific settings.
 *
 * Tier/entitlements are managed by Aether at the organization level.
 * Use getOrganizationTier() from lib/entitlements for tier checks.
 */
export const organizationTable = pgTable(
  "organization",
  {
    id: generateDefaultId(),
    // FK to IDP organization - this ID matches the IDP organization ID
    // Org name/slug resolved from JWT claims at runtime
    idpOrganizationId: text("idp_organization_id").notNull().unique(),
    // Name and slug are owned by the IDP and mirrored here on session login, so
    // an organization can be displayed and addressed without a live token. They
    // are a cache: absent until the first member signs in
    name: text(),
    slug: text(),
    description: text(),
    avatarUrl: text(),
    // Cached from Aether, synced via webhook
    billingAccountId: text(),
    // Whether this is a user's personal workspace (mirrored from the IDP's
    // claim type). A personal repository's paid graph features resolve
    // against its owner's personal workspace plan
    isPersonal: boolean().notNull().default(false),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
    // Legacy soft-delete fields. `organization.deleted` now deletes the row
    // and everything in the workspace (see `lib/idp/deletion`); rows soft-
    // deleted before that are purged by `src/scripts/purgeDeletedOrganizations.ts`
    deletedAt: timestamp("deleted_at"),
    deletionReason: text("deletion_reason"),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("organization_idp_organization_id_idx").on(table.idpOrganizationId),
    ...readPolicies("organization", organizationVisible),
  ],
);

export const organizationRelations = relations(
  organizationTable,
  ({ many }) => ({
    repositories: many(repositoryTable),
    members: many(organizationMemberTable),
  }),
);

export type InsertOrganization = InferInsertModel<typeof organizationTable>;
export type SelectOrganization = InferSelectModel<typeof organizationTable>;

/**
 * Mirrored organization membership.
 *
 * Membership lives in the IDP and reaches Arbor only through session claims. It
 * is mirrored here on every session resolution so that a personal access token,
 * which carries no claims, can still act on organization repositories. Entries
 * are a cache with a freshness window (see `MEMBERSHIP_TTL_MS`), never a source
 * of truth.
 */
export const organizationMemberTable = pgTable(
  "organization_member",
  {
    id: generateDefaultId(),
    userId: uuid()
      .notNull()
      .references(() => userTable.id, { onDelete: "cascade" }),
    organizationId: uuid()
      .notNull()
      .references(() => organizationTable.id, { onDelete: "cascade" }),
    // Roles as claimed by the IDP, e.g. ["owner"], ["admin"], ["member"]
    roles: jsonb().$type<string[]>().notNull().default([]),
    // When this membership was last confirmed, by a session token or by the
    // workspace directory; it is honored for MEMBERSHIP_TTL_MS after this
    syncedAt: generateDefaultDate(),
    // When this membership was last confirmed from identity-provider claims (a
    // session, or a member token on the workspace-repository paths). The
    // directory may re-confirm a row only for a limited time after this, so a
    // stale directory entry cannot keep a membership alive indefinitely
    sessionConfirmedAt: timestamp({
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
  },
  (table) => [
    uniqueIndex().on(table.userId, table.organizationId),
    index().on(table.userId),
    index().on(table.organizationId),
  ],
);

export const organizationMemberRelations = relations(
  organizationMemberTable,
  ({ one }) => ({
    user: one(userTable, {
      fields: [organizationMemberTable.userId],
      references: [userTable.id],
    }),
    organization: one(organizationTable, {
      fields: [organizationMemberTable.organizationId],
      references: [organizationTable.id],
    }),
  }),
);

export type InsertOrganizationMember = InferInsertModel<
  typeof organizationMemberTable
>;
export type SelectOrganizationMember = InferSelectModel<
  typeof organizationMemberTable
>;
