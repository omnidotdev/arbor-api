import { and, eq, sql } from "drizzle-orm";

import { repositoryTable } from "lib/db/schema";
import { isWithinLimit } from "lib/entitlements";
import {
  FEATURE_KEYS,
  billingBypassOrgIds,
} from "lib/graphql/plugins/authorization/constants";

import type { dbPool } from "lib/db/db";
import type { SelectRepository } from "lib/db/schema";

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

/** What `makeWorkspaceRepositoryPrivate` did */
export type MakePrivateOutcome =
  /** Made private now */
  | { status: "made_private"; repository: SelectRepository }
  /** Already private, so nothing was counted or written */
  | { status: "already_private" }
  /** The workspace's plan has no room for another private repository */
  | { status: "limit_reached" }
  /** No such repository in the workspace */
  | { status: "not_found" };

/**
 * Make one workspace repository private if the workspace's plan has room for
 * it, as one atomic step. The workspace's private repositories are counted
 * and the repository is changed inside one transaction holding a lock keyed
 * on the workspace until it commits, so two requests racing for the last
 * slot (two repositories, or two routes) are taken one at a time and the
 * second counts the first. Public repositories are unlimited and never
 * counted. The lock is advisory, so ordinary writes to the workspace's rows
 * never wait on it
 */
export const makeWorkspaceRepositoryPrivate = async (
  db: Pick<typeof dbPool, "transaction">,
  {
    organizationId,
    repositoryId,
  }: { organizationId: string; repositoryId: string },
  checkLimit: PrivateRepositoryLimitCheck = checkPrivateRepositoryLimit,
): Promise<MakePrivateOutcome> =>
  db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`arbor:private-repositories:${organizationId}`}, 0))`,
    );

    const repository = await tx.query.repositoryTable.findFirst({
      where: (table, { and: andOp, eq: eqOp }) =>
        andOp(
          eqOp(table.id, repositoryId),
          eqOp(table.organizationId, organizationId),
        ),
      columns: { visibility: true },
    });
    if (!repository) return { status: "not_found" };
    if (repository.visibility === "private") {
      return { status: "already_private" };
    }

    const privateRepositories = await tx.query.repositoryTable.findMany({
      where: (table, { and: andOp, eq: eqOp }) =>
        andOp(
          eqOp(table.organizationId, organizationId),
          eqOp(table.visibility, "private"),
        ),
      columns: { id: true },
    });
    if (!(await checkLimit(organizationId, privateRepositories.length))) {
      return { status: "limit_reached" };
    }

    const [updated] = await tx
      .update(repositoryTable)
      .set({ visibility: "private", updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(repositoryTable.id, repositoryId),
          eq(repositoryTable.organizationId, organizationId),
        ),
      )
      .returning();

    return updated
      ? { status: "made_private", repository: updated }
      : { status: "not_found" };
  });
