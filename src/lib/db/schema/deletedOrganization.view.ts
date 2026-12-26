import { isNotNull } from "drizzle-orm";
import { pgView } from "drizzle-orm/pg-core";

import { organizationTable } from "./organization.table";

/**
 * Ids of workspaces marked deleted (the legacy soft delete, see `deletedAt`).
 *
 * The read rules (`repositoryVisible`, `repositoryVisibleTo`) use this rather
 * than `organization` itself: under the constrained GraphQL role the
 * `organization` policy hides a workspace from everyone who is not a member,
 * and a deleted workspace has no members left, so a check through it would
 * never see the deletion. A view runs with its owner's rights, so it sees
 * every row. It carries ids only, and is hidden from the API
 * (`SmartTag.plugin.ts`)
 */
export const deletedOrganizationView = pgView("deleted_organization").as((qb) =>
  qb
    .select({ id: organizationTable.id })
    .from(organizationTable)
    .where(isNotNull(organizationTable.deletedAt)),
);
