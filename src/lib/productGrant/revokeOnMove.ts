import { and, inArray, isNull } from "drizzle-orm";

import { productRepositoryGrantTable } from "lib/db/schema";
import describeError from "lib/logging/describeError";
import events from "lib/providers";
import { deleteProductJobTokens } from "./productGrant.service";

import type { dbPool } from "lib/db/db";

/**
 * A repository that moves to another workspace drops every product grant on
 * it. A grant is a workspace administrator's decision about their workspace,
 * so it never follows the repository into a workspace whose administrators
 * did not make it; the product asks again there
 */

type Tx = Pick<typeof dbPool, "query" | "update" | "delete" | "select">;

interface RevokedOnMove {
  id: string;
  serviceUserId: string;
}

/**
 * Revoke every active grant on the repository and delete the products' live
 * job tokens for it, inside the move's own transaction so the move and the
 * revocation land together
 * @returns The grants revoked, for `emitProductGrantsRevokedOnMove`
 */
export const revokeProductGrantsOnMove = async (
  tx: Tx,
  repositoryId: string,
): Promise<RevokedOnMove[]> => {
  const grants = await tx.query.productRepositoryGrantTable.findMany({
    where: (table, { eq }) => eq(table.repositoryId, repositoryId),
    columns: { id: true, serviceUserId: true, revokedAt: true },
  });
  const active = grants.filter((grant) => !grant.revokedAt);
  if (!active.length) return [];

  const now = new Date().toISOString();
  await tx
    .update(productRepositoryGrantTable)
    .set({ revokedAt: now, landWhenChecksPass: false, updatedAt: now })
    .where(
      and(
        inArray(
          productRepositoryGrantTable.id,
          active.map((grant) => grant.id),
        ),
        isNull(productRepositoryGrantTable.revokedAt),
      ),
    );

  for (const serviceUserId of new Set(active.map((g) => g.serviceUserId)))
    await deleteProductJobTokens(tx, serviceUserId, repositoryId);

  return active.map(({ id, serviceUserId }) => ({ id, serviceUserId }));
};

/**
 * Emit `arbor.product_grant.revoked` for each grant a move revoked, once the
 * move has committed. Fire-and-forget
 */
export const emitProductGrantsRevokedOnMove = (
  revoked: RevokedOnMove[],
  {
    repositoryId,
    sourceOrganizationId,
    movedById,
  }: {
    repositoryId: string;
    /** The workspace that granted them, which the repository left */
    sourceOrganizationId: string | null;
    movedById: string;
  },
  emit: (event: Parameters<typeof events.emit>[0]) => Promise<unknown> = (
    event,
  ) => events.emit(event),
): void => {
  for (const grant of revoked) {
    emit({
      type: "arbor.product_grant.revoked",
      data: {
        grantId: grant.id,
        repositoryId,
        serviceUserId: grant.serviceUserId,
        revokedById: movedById,
        reason: "repository-moved",
      },
      organizationId: sourceOrganizationId ?? repositoryId,
      subject: grant.id,
    }).catch((err) =>
      console.warn("[arbor] Event emit failed", describeError(err)),
    );
  }
};
