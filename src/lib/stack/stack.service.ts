import { asc, eq } from "drizzle-orm";

import { evaluateBranchProtection } from "lib/branchProtection/branchProtection";
import { dbPool } from "lib/db/db";
import { changeTable, stackTable } from "lib/db/schema";
import { gitService, repositoryService, storageKeyFor } from "lib/git";
import describeError from "lib/logging/describeError";
import {
  grantedApprovals,
  grantedCheckVerdict,
} from "lib/productGrant/grantedLanding";
import events from "lib/providers";
import { extractIssueReferences } from "lib/references/issueReferences";

import type { SelectChange } from "lib/db/schema";

/**
 * Result of a mergeability computation for a single change.
 *
 * A change is mergeable only when every required verification check has passed;
 * blockingChecks lists the names of the required checks that are not yet passed.
 */
export interface Mergeability {
  mergeable: boolean;
  blockingChecks: string[];
}

/**
 * Why a merge could not proceed.
 *
 * These are stable, machine-readable reasons; the GraphQL layer maps them to a
 * generic user-facing message so no internal detail leaks.
 */
type MergeChangeErrorReason =
  | "not-found"
  | "not-open"
  | "not-mergeable"
  | "branch-protected"
  | "parent-unmerged"
  | "repository-unavailable"
  | "out-of-date"
  | "unrelated-histories"
  | "head-moved"
  | "git-error";

/**
 * The shape of the merge that would land the change onto its stack base branch.
 *
 * - fast-forward: the base branch is an ancestor of the change commit (or the
 *   change is already contained), so landing only advances the base branch
 * - merge-commit: kept for the API's landing-shape contract; never produced now
 *   that landing is fast-forward only (a diverged base is refused instead)
 */
type MergeMode = "fast-forward" | "merge-commit";

interface MergeChangeOptions {
  /**
   * A granted product's landing, with no human in the loop: only required
   * checks of the change's commit count and at least one must exist, only
   * approvals given on the change's commit count (never the product's),
   * and `recheck` re-runs the grant's landing decision just before the base
   * branch moves, returning why not or null
   */
  granted?: {
    productUserId: string;
    recheck: () => Promise<string | null>;
  };
  /**
   * The commit the caller checked before asking to merge. When given, the
   * change lands only if its recorded commit is still this one, compared under
   * a row lock in the transaction that records the landing, otherwise the
   * merge is refused as "head-moved" and nothing lands
   */
  expectedCommitSha?: string;
}

/**
 * Outcome of attempting to merge a change.
 *
 * On success the change is landed on its base branch (a fast-forward or a merge
 * commit); recordedTargetOid is the resulting base tip. deferred is false when
 * the branch was advanced, and reserved as true for a future queue path that
 * only records intent.
 */
export type MergeChangeOutcome =
  | {
      ok: true;
      changeId: string;
      mode: MergeMode;
      recordedTargetOid: string;
      deferred: boolean;
    }
  | {
      ok: false;
      reason: MergeChangeErrorReason;
      blockingChecks?: string[];
    };

/**
 * Distinct approving reviewers on a change's linked pull request (0 when the
 * change has no pull request, so a rule requiring approvals blocks until one is
 * opened and approved). Counts distinct reviewers so a single reviewer's repeated
 * approval is not double-counted.
 */
async function countApprovals(pullRequestId: string | null): Promise<number> {
  if (!pullRequestId) return 0;
  const reviews = await dbPool.query.pullRequestReviewTable.findMany({
    where: (table, { and, eq: eqOp }) =>
      and(
        eqOp(table.pullRequestId, pullRequestId),
        eqOp(table.state, "approved"),
      ),
    columns: { reviewerId: true },
  });
  return new Set(reviews.map((review) => review.reviewerId)).size;
}

/**
 * Stack service: the backend operations for Arbor's stacked-change + merge model.
 *
 * Read operations (computeMergeability, getStackChanges) are pure database reads
 * and always safe. The merge operation is deliberately non-destructive: it never
 * force-updates, deletes or rewrites any existing branch or history, and records
 * merge intent under a namespaced ref rather than advancing the base branch (see
 * mergeChange).
 */
export const stackService = {
  /**
   * Compute whether a change is mergeable from its verification checks.
   *
   * Mergeable means every required check has status "passed"; blockingChecks
   * lists the required checks that are not passed. A change with no required
   * checks is vacuously mergeable. Pure database read, always safe.
   */
  async computeMergeability(changeId: string): Promise<Mergeability> {
    const checks = await dbPool.query.verificationCheckTable.findMany({
      where: (table, { eq }) => eq(table.changeId, changeId),
      columns: { name: true, status: true, required: true },
    });

    const blockingChecks = checks
      .filter((check) => check.required && check.status !== "passed")
      .map((check) => check.name);

    return { mergeable: blockingChecks.length === 0, blockingChecks };
  },

  /**
   * List a stack's changes in bottom-up order (by position).
   *
   * Each change carries its parentChangeId, so the caller can reconstruct the
   * stack's dependency graph (DAG) order. Pure database read, always safe.
   */
  async getStackChanges(stackId: string): Promise<SelectChange[]> {
    return dbPool.query.changeTable.findMany({
      where: (table, { eq }) => eq(table.stackId, stackId),
      orderBy: (table) => [asc(table.position)],
    });
  },

  /**
   * Merge a change onto its stack's base branch, safely.
   *
   * Preconditions, all enforced before any git access:
   * - the change exists and is still open
   * - computeMergeability passes (every required check has passed)
   * - the change is the bottom unmerged change of its stack (its parent is null
   *   or already merged), so the stack lands in dependency order
   *
   * Git behaviour (non-destructive by design): the base branch advances to the
   * change commit by fast-forward only (gitService.mergeChangeIntoBranch). A
   * base that has moved on without the change is refused as "out-of-date"
   * (update the change first), and one sharing no history as
   * "unrelated-histories"; either way the base is left untouched, so no work
   * only the base has is ever dropped. Nothing is force-updated, deleted or
   * rewritten.
   *
   * With `expectedCommitSha`, the change's recorded commit is compared under a
   * row lock in the transaction that lands it, and a change whose commit moved
   * is refused as "head-moved" with nothing landed.
   *
   * On success the change status transitions to "merged" and, when it was the
   * stack's last open change, the stack status transitions to "merged". Any git
   * failure is caught and surfaced as a typed reason, never thrown.
   */
  async mergeChange(
    changeId: string,
    actorUserId: string,
    { granted, expectedCommitSha }: MergeChangeOptions = {},
  ): Promise<MergeChangeOutcome> {
    const change = await dbPool.query.changeTable.findFirst({
      where: (table, { eq }) => eq(table.id, changeId),
      with: {
        stack: true,
        repository: { with: { owner: true } },
      },
    });

    if (!change?.stack || !change.repository) {
      return { ok: false, reason: "not-found" };
    }

    if (change.status !== "open") {
      return { ok: false, reason: "not-open" };
    }

    // Gate on required verification checks
    const mergeability = await this.computeMergeability(changeId);
    if (!mergeability.mergeable) {
      return {
        ok: false,
        reason: "not-mergeable",
        blockingChecks: mergeability.blockingChecks,
      };
    }

    // A landing with no human in the loop also needs at least one required
    // check of the very commit that lands, so a repository with none, or a
    // check of other code, never counts as verified
    if (granted && (await grantedCheckVerdict(dbPool, change)) !== "passed") {
      return {
        ok: false,
        reason: "not-mergeable",
        blockingChecks: [
          "at least one required check of this commit must pass",
        ],
      };
    }

    // Gate on the target branch's protection rules (per-branch policy on top of
    // the per-change check gate above; empty by default, so unprotected repos are
    // unaffected). Required checks are already satisfied to reach here, so this
    // enforces the additional per-branch conditions, chiefly required approvals
    const rules = await dbPool.query.branchProtectionRuleTable.findMany({
      where: (table, { eq: eqOp }) =>
        eqOp(table.repositoryId, change.repositoryId),
      columns: {
        refPattern: true,
        requiredApprovals: true,
        requirePassingChecks: true,
      },
    });
    if (rules.length > 0) {
      const approvals = granted
        ? await grantedApprovals(dbPool, change, granted.productUserId)
        : await countApprovals(change.pullRequestId);
      const protection = evaluateBranchProtection(
        rules,
        change.stack.baseBranch,
        { approvals, checkVerdict: "passed" },
      );
      if (!protection.allowed) {
        return {
          ok: false,
          reason: "branch-protected",
          blockingChecks: protection.reasons,
        };
      }
    }

    // Only the bottom unmerged change may land: its parent must be absent or
    // already merged, so the stack lands in dependency order
    if (change.parentChangeId) {
      const parent = await dbPool.query.changeTable.findFirst({
        where: (table, { eq }) => eq(table.id, change.parentChangeId as string),
        columns: { status: true },
      });
      if (parent?.status !== "merged") {
        return { ok: false, reason: "parent-unmerged" };
      }
    }

    // The change must carry a commit to land
    const headOid = change.commitSha;
    if (!headOid) {
      return { ok: false, reason: "git-error" };
    }

    // Refuse early when the change already moved off the commit the caller
    // checked; the decisive comparison happens again under the row lock below
    if (expectedCommitSha && headOid !== expectedCommitSha) {
      return { ok: false, reason: "head-moved" };
    }

    const storage = await storageKeyFor(change.repository, dbPool);
    if (!storage) {
      return { ok: false, reason: "repository-unavailable" };
    }
    const { owner: storageOwner, name: storageName } = storage;

    const exists = await repositoryService.exists(storageOwner, storageName);
    if (!exists) {
      return { ok: false, reason: "repository-unavailable" };
    }

    // Verify the base branch resolves before attempting the landing
    const baseBranch = change.stack.baseBranch;
    const baseTip = await gitService.resolveRef(
      storageOwner,
      storageName,
      `refs/heads/${baseBranch}`,
    );
    if (!baseTip) {
      return { ok: false, reason: "repository-unavailable" };
    }

    // Attribute the merge to the acting user
    const actor = await dbPool.query.userTable.findFirst({
      where: (table, { eq }) => eq(table.id, actorUserId),
      columns: { name: true, email: true, username: true },
    });
    const author = {
      name: actor?.name ?? actor?.username ?? "Arbor",
      email: actor?.email ?? "merge@arbor.omni.dev",
    };

    // A granted landing is decided again as late as possible, so a grant
    // revoked or landing turned off mid-merge stops the branch from moving
    if (granted) {
      const refusal = await granted.recheck();
      if (refusal)
        return {
          ok: false,
          reason: "not-mergeable",
          blockingChecks: [refusal],
        };
    }

    // Land and record the landing in one transaction holding the change's row
    // lock, so its recorded commit cannot move between the comparison with the
    // caller's expected commit and the base branch moving
    const landed = await dbPool.transaction(
      async (tx): Promise<MergeChangeOutcome> => {
        if (expectedCommitSha) {
          const [locked] = await tx
            .select({ commitSha: changeTable.commitSha })
            .from(changeTable)
            .where(eq(changeTable.id, changeId))
            .for("update");
          if (locked?.commitSha !== expectedCommitSha) {
            return { ok: false, reason: "head-moved" };
          }
        }

        // Land the change onto the base branch by fast-forward only, never
        // rewriting history or dropping work the base has
        const merged = await gitService.mergeChangeIntoBranch(
          storageOwner,
          storageName,
          headOid,
          baseBranch,
          author,
          `Merge change: ${change.title}`,
        );
        if (!merged.sha) {
          // A base that moved on (or shares no history) is refused untouched
          return { ok: false, reason: merged.refusal ?? "git-error" };
        }

        // Transition the change to merged, and the stack too when this was its
        // last open change
        const now = new Date().toISOString();
        await tx
          .update(changeTable)
          .set({ status: "merged", updatedAt: now })
          .where(eq(changeTable.id, changeId));

        const remainingOpen = await tx.query.changeTable.findFirst({
          where: (table, { and, eq, ne }) =>
            and(
              eq(table.stackId, change.stackId),
              ne(table.status, "merged"),
              ne(table.status, "abandoned"),
            ),
          columns: { id: true },
        });

        await tx
          .update(stackTable)
          .set(
            remainingOpen
              ? { updatedAt: now }
              : { status: "merged", updatedAt: now },
          )
          .where(eq(stackTable.id, change.stackId));

        // Landing is fast-forward only, so the base never gets a merge commit
        return {
          ok: true,
          changeId,
          mode: "fast-forward",
          recordedTargetOid: merged.sha,
          deferred: false,
        };
      },
    );
    if (!landed.ok) return landed;

    // Emit a merged event carrying any issue/task references the change links, so
    // Backfeed (feedback) and Runa (tasks) can close their loop. Fire-and-forget
    // so it never affects the merge outcome
    const references = extractIssueReferences(
      `${change.title}\n${change.description ?? ""}`,
    );
    events
      .emit({
        type: "arbor.change.merged",
        data: {
          changeId,
          repositoryId: change.repositoryId,
          pullRequestId: change.pullRequestId ?? null,
          title: change.title,
          references,
        },
        organizationId: change.repositoryId,
        subject: changeId,
      })
      .catch((err) =>
        console.warn("[arbor] Event emit failed", describeError(err)),
      );

    return landed;
  },
};
