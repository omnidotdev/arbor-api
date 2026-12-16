import { grantableProductFor } from "lib/auth/serviceUsers";
import { scopeAllowsRef } from "lib/auth/tokenScope";
import { evaluateBranchProtection } from "lib/branchProtection/branchProtection";
import { classifyRequiredChecks } from "lib/mergeQueue/queueGate";
import { findActiveProductGrant, scopeWithinGrant } from "./grantAccess";

import type { TokenScope } from "lib/auth/tokenScope";
import type { dbPool } from "lib/db/db";
import type { SelectUser } from "lib/db/schema";

/**
 * Whether a granted product may land its own change.
 *
 * A product's job token writes only its own branches (`refs/heads/halcyon/**`),
 * so it never holds the base branch a change lands on. It may still land a
 * change it opened, but only when a repository administrator turned landing on
 * for its grant and the change is verified without a human in the loop:
 * - the token is a job token for this repository, inside the grant's refs
 * - the change's head is one of the token's branches, and still points at the
 *   commit that lands (so what was checked is what merges)
 * - at least one required check exists and every required check passed (a
 *   repository with no checks never counts as verified)
 * - the base branch's protection rules allow it, approvals included
 *
 * This is the only way a product lands work: never by pushing to the base
 * branch, and never through `mergePullRequest`, whose write check does not
 * count grants
 */

/** Why a granted product may not land a change, as a stable reason */
type GrantedLandingRefusal =
  | "not-granted"
  | "landing-off"
  | "head-outside-scope"
  | "head-moved"
  | "checks-not-passed"
  | "branch-protected";

/** The change fields a landing decision reads */
export interface LandingChange {
  id: string;
  repositoryId: string;
  headBranch: string | null;
  commitSha: string | null;
  pullRequestId: string | null;
  baseBranch: string;
}

interface GrantedLandingArgs {
  user: Pick<SelectUser, "id" | "identityProviderId">;
  scope: TokenScope;
  change: LandingChange;
  db: Pick<typeof dbPool, "query">;
  /** The commit a branch of the change's repository points at, or null */
  resolveBranchTip: (branch: string) => Promise<string | null>;
}

/** User-facing text for each refusal, free of internal detail */
export const GRANTED_LANDING_MESSAGES: Record<GrantedLandingRefusal, string> = {
  "not-granted": "Change not found or not writable",
  "landing-off": "Merging is not turned on for this product in this repository",
  "head-outside-scope": "The change's branch is not one this credential writes",
  "head-moved": "The change's branch has moved since the change was created",
  "checks-not-passed":
    "At least one required check must run, and every required check must pass",
  "branch-protected": "The base branch's protection rules do not allow this",
};

/**
 * Null when the product may land the change, otherwise why not. Reads only;
 * the landing itself still goes through `stackService.mergeChange`, which
 * re-checks the checks and protection rules at merge time
 */
export const grantedLandingRefusal = async ({
  user,
  scope,
  change,
  db,
  resolveBranchTip,
}: GrantedLandingArgs): Promise<GrantedLandingRefusal | null> => {
  if (!grantableProductFor(user)) return "not-granted";

  const grant = await findActiveProductGrant(db, change.repositoryId, user.id);
  if (!grant || !scopeWithinGrant(scope, change.repositoryId, grant))
    return "not-granted";
  if (!grant.landWhenChecksPass) return "landing-off";

  if (
    !change.headBranch ||
    !scopeAllowsRef(
      scope,
      change.repositoryId,
      `refs/heads/${change.headBranch}`,
    )
  )
    return "head-outside-scope";
  if (
    !change.commitSha ||
    (await resolveBranchTip(change.headBranch)) !== change.commitSha
  )
    return "head-moved";

  const checks = await db.query.verificationCheckTable.findMany({
    where: (table, { eq }) => eq(table.changeId, change.id),
    columns: { status: true, required: true },
  });
  const checkVerdict = classifyRequiredChecks(checks, {
    requireAtLeastOne: true,
  });
  if (checkVerdict !== "passed") return "checks-not-passed";

  const rules = await db.query.branchProtectionRuleTable.findMany({
    where: (table, { eq }) => eq(table.repositoryId, change.repositoryId),
    columns: {
      refPattern: true,
      requiredApprovals: true,
      requirePassingChecks: true,
    },
  });
  if (rules.length) {
    const pullRequestId = change.pullRequestId;
    const reviews = pullRequestId
      ? await db.query.pullRequestReviewTable.findMany({
          where: (table, { and, eq }) =>
            and(
              eq(table.pullRequestId, pullRequestId),
              eq(table.state, "approved"),
            ),
          columns: { reviewerId: true },
        })
      : [];
    // The product's own approval never counts toward its landing
    const approvals = new Set(
      reviews
        .map((review) => review.reviewerId)
        .filter((reviewerId) => reviewerId !== user.id),
    ).size;

    if (
      !evaluateBranchProtection(rules, change.baseBranch, {
        approvals,
        checkVerdict,
      }).allowed
    )
      return "branch-protected";
  }

  return null;
};
