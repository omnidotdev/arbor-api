import { eq } from "drizzle-orm";

import { organizationTable, purgedOrganizationTable } from "lib/db/schema";

import type { OrganizationClaim } from "@omnidotdev/providers";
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
 * Find or create the Arbor organization row for a workspace claim. The
 * identity provider owns the organization, so the row only caches the claimed
 * name and slug.
 *
 * Null for a workspace deleted for good. Checked after the row is there, so a
 * deletion that recorded itself while this ran is seen: either it removes the
 * row, or it had already looked and the sweep does (`sweepPurgedWorkspaces`).
 * The row is not removed here, since another request may have just put a
 * repository in it, whose storage only the full deletion cleans up
 */
export const ensureOrganization = async (
  db: Pick<typeof dbPool, "query" | "insert" | "select">,
  claim: OrganizationClaim,
): Promise<{ id: string; slug: string | null } | null> => {
  if (await isOrganizationPurged(db, claim.id)) return null;

  const find = () =>
    db.query.organizationTable.findFirst({
      where: (table, { eq: eqOp }) => eqOp(table.idpOrganizationId, claim.id),
      columns: { id: true, slug: true },
    });

  const existing = await find();
  if (existing) return existing;

  const [created] = await db
    .insert(organizationTable)
    .values({
      idpOrganizationId: claim.id,
      name: claim.name,
      slug: claim.slug,
      isPersonal: claim.type === "personal",
    })
    .onConflictDoNothing({ target: organizationTable.idpOrganizationId })
    .returning({ id: organizationTable.id, slug: organizationTable.slug });
  // Without a row, a concurrent creation won the race: read that one
  const organization = created ?? (await find());

  if (await isOrganizationPurged(db, claim.id)) return null;
  if (!organization) throw new Error("organization row missing after create");
  return organization;
};
