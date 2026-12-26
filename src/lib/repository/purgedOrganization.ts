import { eq } from "drizzle-orm";

import { organizationTable, purgedOrganizationTable } from "lib/db/schema";

import type { dbPool } from "lib/db/db";

/** Shown when a claim names a workspace that was deleted for good */
export const WORKSPACE_GONE_MESSAGE = "This workspace no longer exists";

/**
 * Whether an identity provider organization's workspace was purged
 * (`organization.deleted`, see `lib/idp/deletion`), so a claim naming it is
 * stale and must not re-create the workspace
 */
export const isOrganizationPurged = async (
  db: Pick<typeof dbPool, "select">,
  idpOrganizationId: string,
): Promise<boolean> => {
  const rows = await db
    .select({ id: purgedOrganizationTable.idpOrganizationId })
    .from(purgedOrganizationTable)
    .where(eq(purgedOrganizationTable.idpOrganizationId, idpOrganizationId))
    .limit(1);
  return rows.length > 0;
};

/**
 * Undo a workspace row just created for a claim, if the workspace was purged
 * meanwhile. A purge that commits between the check before the insert and the
 * insert itself is seen here, so the row never outlives it. Null when dropped
 */
export const dropIfPurged = async <T extends { id: string }>(
  db: Pick<typeof dbPool, "select" | "delete">,
  idpOrganizationId: string,
  created: T,
): Promise<T | null> => {
  if (!(await isOrganizationPurged(db, idpOrganizationId))) return created;

  await db
    .delete(organizationTable)
    .where(eq(organizationTable.id, created.id));
  return null;
};
