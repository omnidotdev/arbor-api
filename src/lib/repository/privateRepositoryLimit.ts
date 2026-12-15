import { isWithinLimit } from "lib/entitlements";
import {
  FEATURE_KEYS,
  billingBypassOrgIds,
} from "lib/graphql/plugins/authorization/constants";

import type { dbPool } from "lib/db/db";

/** Shown when a workspace's plan has no room for another private repository */
export const PRIVATE_REPOSITORY_LIMIT_MESSAGE =
  "Maximum number of private repositories reached for your plan";

/** Decide whether a workspace holding `currentCount` private repositories may hold one more */
export type PrivateRepositoryLimitCheck = (
  organizationId: string,
  currentCount: number,
) => Promise<boolean>;

/** The plan's `max_private_repos`, through the entitlements service */
const checkPrivateRepositoryLimit: PrivateRepositoryLimitCheck = (
  organizationId,
  currentCount,
) =>
  isWithinLimit(
    { organizationId },
    FEATURE_KEYS.MAX_PRIVATE_REPOS,
    currentCount,
    billingBypassOrgIds,
  );

/**
 * Whether a workspace may make one more of its repositories private: counts
 * the private repositories it holds now and asks its plan. Public
 * repositories are unlimited and never counted
 */
export const allowsAnotherPrivateRepository = async (
  db: Pick<typeof dbPool, "query">,
  organizationId: string,
  checkLimit: PrivateRepositoryLimitCheck = checkPrivateRepositoryLimit,
): Promise<boolean> => {
  const privateRepositories = await db.query.repositoryTable.findMany({
    where: (table, { and, eq }) =>
      and(
        eq(table.organizationId, organizationId),
        eq(table.visibility, "private"),
      ),
    columns: { id: true },
  });

  return checkLimit(organizationId, privateRepositories.length);
};
