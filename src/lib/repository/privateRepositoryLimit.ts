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

/**
 * Take the lock every change to a workspace's count of private repositories
 * holds until its transaction ends: creating a private repository in the
 * workspace, making one of its repositories private, and moving a private
 * repository into it. Count and write under it (`roomForPrivateRepository`),
 * so two such changes racing for the workspace's last slot are taken one at a
 * time and the second counts the first. Advisory, so ordinary writes to the
 * workspace's rows never wait on it
 */
export const lockWorkspacePrivateRepositories = async (
  tx: Pick<typeof dbPool, "execute">,
  organizationId: string,
): Promise<void> => {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`arbor:private-repositories:${organizationId}`}, 0))`,
  );
};

/**
 * Whether the workspace's plan has room for one more private repository,
 * counting the private repositories it holds now. Call it inside the
 * transaction holding `lockWorkspacePrivateRepositories`, then write in that
 * same transaction. Public repositories are unlimited and never counted
 */
export const roomForPrivateRepository = async (
  tx: Pick<typeof dbPool, "query">,
  organizationId: string,
  checkLimit: PrivateRepositoryLimitCheck = checkPrivateRepositoryLimit,
): Promise<boolean> => {
  const privateRepositories = await tx.query.repositoryTable.findMany({
    where: (table, { and: andOp, eq: eqOp }) =>
      andOp(
        eqOp(table.organizationId, organizationId),
        eqOp(table.visibility, "private"),
      ),
    columns: { id: true },
  });

  return checkLimit(organizationId, privateRepositories.length);
};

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
 * it, as one atomic step: counted and changed in one transaction holding the
 * workspace's lock (`lockWorkspacePrivateRepositories`), so it cannot race
 * another make-private, a private creation, or a private move into the
 * workspace past the plan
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
    await lockWorkspacePrivateRepositories(tx, organizationId);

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

    if (!(await roomForPrivateRepository(tx, organizationId, checkLimit))) {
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
