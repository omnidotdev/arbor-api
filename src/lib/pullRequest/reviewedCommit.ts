import { eq } from "drizzle-orm";

import { pullRequestReviewTable } from "lib/db/schema";
import { gitService, storageKeyFor } from "lib/git";
import describeError from "lib/logging/describeError";

import type { dbPool } from "lib/db/db";
import type { StorageKeyRepository } from "lib/git";

/**
 * The commit each pull request review was given on.
 *
 * An approval is of the code its reviewer saw: the pull request's head when
 * they reviewed. Recording that commit lets a landing count only approvals of
 * the very commit that lands, so moving a branch after a review can never
 * carry the approval to other code. The server records it after every review
 * write that sets the review's state; a review whose head could not be
 * resolved records none, and counts toward no commit
 */

type ReviewDb = Pick<typeof dbPool, "query" | "update">;

/** The commit a branch of a repository points at, or null */
type ResolveBranchTip = (
  repository: StorageKeyRepository,
  branch: string,
  db: ReviewDb,
) => Promise<string | null>;

const resolveBranchTip: ResolveBranchTip = async (repository, branch, db) => {
  const storage = await storageKeyFor(repository, db);
  if (!storage) return null;
  return gitService.resolveRef(
    storage.owner,
    storage.name,
    `refs/heads/${branch}`,
  );
};

/**
 * Record the pull request's current head on the review. Never throws: on any
 * failure the review records no commit, which no commit-pinned count accepts
 * @returns The commit recorded, or null
 */
export const recordReviewedCommit = async (
  db: ReviewDb,
  reviewId: string,
  resolve: ResolveBranchTip = resolveBranchTip,
): Promise<string | null> => {
  let commitSha: string | null = null;
  try {
    const review = await db.query.pullRequestReviewTable.findFirst({
      where: (table, { eq: eqOp }) => eqOp(table.id, reviewId),
      columns: { id: true },
      with: {
        pullRequest: {
          columns: { sourceBranch: true },
          with: {
            repository: {
              columns: {
                id: true,
                slug: true,
                ownerId: true,
                storageKey: true,
              },
              with: { owner: { columns: { username: true } } },
            },
          },
        },
      },
    });
    const pullRequest = review?.pullRequest;
    if (!pullRequest?.repository) return null;

    commitSha = await resolve(
      pullRequest.repository,
      pullRequest.sourceBranch,
      db,
    ).catch(() => null);
  } catch (err) {
    console.warn("[arbor] Reviewed commit lookup failed", describeError(err));
  }

  try {
    await db
      .update(pullRequestReviewTable)
      .set({ commitSha })
      .where(eq(pullRequestReviewTable.id, reviewId));
  } catch (err) {
    console.warn(
      "[arbor] Recording the reviewed commit failed",
      describeError(err),
    );
    return null;
  }
  return commitSha;
};
