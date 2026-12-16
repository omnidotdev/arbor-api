import { and, inArray, isNotNull, lt } from "drizzle-orm";

import { createPersonalAccessTokenRecord } from "lib/auth/personalAccessToken";
import {
  FIRST_PARTY_SERVICE_USERS,
  grantableProductFor,
} from "lib/auth/serviceUsers";
import { personalAccessTokenTable, userTable } from "lib/db/schema";
import { findActiveProductGrant } from "./grantAccess";
import { productCallerOf } from "./productGrant.service";

import type { TokenScope } from "lib/auth/tokenScope";
import type { dbPool } from "lib/db/db";
import type { SelectUser } from "lib/db/schema";

/**
 * Short-lived repository tokens for a granted product.
 *
 * A product does each job (reading a repository, pushing a fix branch, opening
 * a pull request) with a token minted for that job: confined to the one
 * repository, to the refs its grant names, and expiring in an hour. Its own
 * long-lived token is read-only and only reaches these endpoints, so a leaked
 * job token reaches one repository's product branches for an hour at most, and
 * cannot mint another
 */

/** How long a minted job token lives */
export const PRODUCT_TOKEN_TTL_SECONDS = 3600;

export interface MintProductRepositoryTokenResult {
  token: string | null;
  expiresAt: string | null;
  permission: "read" | "write" | null;
  /** The refs the token may write, from the grant */
  refPatterns: string[] | null;
  error: string | null;
}

const refuse = (error: string): MintProductRepositoryTokenResult => ({
  token: null,
  expiresAt: null,
  permission: null,
  refPatterns: null,
  error,
});

interface MintArgs {
  observer: Pick<SelectUser, "id" | "identityProviderId"> | null;
  scope: TokenScope | null | undefined;
  repositoryId: string;
  permission: unknown;
  db: typeof dbPool;
  /** Seam for tests; defaults to the shared token creation path */
  create?: typeof createPersonalAccessTokenRecord;
}

/**
 * Mint a one-hour token for a repository the calling product holds an active
 * grant on, `read` or `write`, confined to that repository and the grant's
 * refs. Only the product's own unconfined token mints; only its hash is stored
 */
export const mintProductRepositoryToken = async ({
  observer,
  scope,
  repositoryId,
  permission,
  db,
  create = createPersonalAccessTokenRecord,
}: MintArgs): Promise<MintProductRepositoryTokenResult> => {
  const caller = productCallerOf({ observer, scope });
  if (!caller) return refuse("Unauthorized");

  if (permission !== "read" && permission !== "write")
    return refuse("Invalid permission");

  const grant = await findActiveProductGrant(
    db,
    repositoryId,
    caller.observer.id,
  );
  if (!grant) return refuse("Repository not found");

  const payload = await create({
    observer: { id: caller.observer.id },
    name: `${caller.product.username} ${permission} job`,
    permission,
    repositoryScopes: [
      { repositoryId, refPatterns: grant.refPatterns, pathPatterns: null },
    ],
    expiresInSeconds: PRODUCT_TOKEN_TTL_SECONDS,
    callerScope: scope,
    db,
  });
  if (!payload.expiresAt) throw new Error("Minted token has no expiry");

  return {
    token: payload.token,
    expiresAt: new Date(payload.expiresAt).toISOString(),
    permission,
    refPatterns: grant.refPatterns,
    error: null,
  };
};

/** Gatekeeper subs of every product that can be granted repositories */
const grantableProductSubs = () =>
  FIRST_PARTY_SERVICE_USERS.filter((def) => grantableProductFor(def)).map(
    (def) => def.identityProviderId,
  );

/**
 * Delete expired job tokens minted for granted products. An expired token is
 * already refused on use, so this only keeps the table from growing with
 * every job. A product's own long-lived token never expires and is left alone
 * @returns How many tokens were deleted
 */
export const sweepExpiredProductTokens = async (
  db: Pick<typeof dbPool, "delete" | "select">,
  now: Date = new Date(),
): Promise<number> => {
  const subs = grantableProductSubs();
  if (!subs.length) return 0;

  const deleted = await db
    .delete(personalAccessTokenTable)
    .where(
      and(
        isNotNull(personalAccessTokenTable.expiresAt),
        lt(personalAccessTokenTable.expiresAt, now.toISOString()),
        inArray(
          personalAccessTokenTable.userId,
          db
            .select({ id: userTable.id })
            .from(userTable)
            .where(inArray(userTable.identityProviderId, subs)),
        ),
      ),
    )
    .returning({ id: personalAccessTokenTable.id });

  return deleted.length;
};
