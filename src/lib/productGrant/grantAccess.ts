import { sql } from "drizzle-orm";

import type { TokenScope } from "lib/auth/tokenScope";
import type { dbPool } from "lib/db/db";

/**
 * What an active product grant lets its product do in a repository.
 *
 * The grant makes the repository readable to the product's service user, as
 * a collaborator would be. It confers write only to a token confined to that
 * repository whose ref patterns sit inside the grant's: the short-lived token
 * the product mints per job (`mintProductRepositoryToken`). The product's own
 * long-lived token is read-only and unconfined, so it never writes through a
 * grant, and a minted token never reaches a ref outside the grant
 */

/** The grant fields access decisions read */
export interface ActiveProductGrant {
  id: string;
  refPatterns: string[];
  landWhenChecksPass: boolean;
}

/**
 * The active (unrevoked) grant a service user holds on a repository, if any.
 * None in a workspace marked deleted (see `resolveRepositorySummary`)
 */
export const findActiveProductGrant = async (
  db: Pick<typeof dbPool, "query">,
  repositoryId: string,
  serviceUserId: string,
): Promise<ActiveProductGrant | null> => {
  const grant = await db.query.productRepositoryGrantTable.findFirst({
    where: (table, { and: andOp, eq: eqOp, isNull: isNullOp }) =>
      andOp(
        eqOp(table.repositoryId, repositoryId),
        eqOp(table.serviceUserId, serviceUserId),
        isNullOp(table.revokedAt),
        sql`not exists (select 1 from repository r join organization o on o.id = r.organization_id where r.id = ${table.repositoryId} and o.deleted_at is not null)`,
      ),
    columns: { id: true, refPatterns: true, landWhenChecksPass: true },
  });

  return grant ?? null;
};

/**
 * Whether a credential is confined to the repository within the grant's refs:
 * write permission, the repository listed, and ref patterns present and each
 * one of the grant's own. Anything wider (unconfined, every ref, another
 * pattern) fails closed
 */
export const scopeWithinGrant = (
  scope: TokenScope | null | undefined,
  repositoryId: string,
  grant: Pick<ActiveProductGrant, "refPatterns">,
): boolean => {
  if (!scope || scope.permission !== "write" || scope.repositories === null)
    return false;

  const bound = scope.repositories.find((r) => r.repositoryId === repositoryId);
  if (!bound?.refPatterns?.length) return false;

  return bound.refPatterns.every((pattern) =>
    grant.refPatterns.includes(pattern),
  );
};
