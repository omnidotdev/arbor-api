import { EXPORTABLE } from "graphile-export";
import { context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import { recordReviewedCommit } from "lib/pullRequest/reviewedCommit";

import type { dbPool } from "lib/db/db";
import type { ObjectStep } from "postgraphile/grafast";
import type { PlanWrapperFn } from "postgraphile/utils";

/**
 * Record the commit a review was given on: the pull request's head, after a
 * review is created and after an update that sets its state (approving,
 * requesting changes). An update that only edits the body keeps the commit
 * the state was given on. The column takes no client value (SmartTag.plugin.ts)
 *
 * The side effect depends on the written row's id, so it runs only after the
 * write and its authorization guard succeeded
 */
const recordAfterWrite = (onlyWhenStateSet: boolean): PlanWrapperFn =>
  EXPORTABLE(
    (
      context,
      sideEffect,
      recordReviewedCommit,
      onlyWhenStateSet,
    ): PlanWrapperFn =>
      (plan, _, fieldArgs) => {
        const $payload = plan() as ObjectStep<{ result: any }>;
        const $row = $payload.getStepForKey("result") as any;
        const $db = context().get("db");
        // An update without a state keeps the commit its state was given on
        const $state = onlyWhenStateSet
          ? fieldArgs.getRaw(["input", "patch", "state"])
          : null;

        sideEffect(
          $state ? [$row.get("id"), $db, $state] : [$row.get("id"), $db],
          async ([id, db, state]) => {
            if (typeof id !== "string") return;
            if (onlyWhenStateSet && state == null) return;
            await recordReviewedCommit(db as typeof dbPool, id);
          },
        );

        return $payload;
      },
    [context, sideEffect, recordReviewedCommit, onlyWhenStateSet],
  );

const ReviewedCommitPlugin = wrapPlans({
  Mutation: {
    createPullRequestReview: recordAfterWrite(false),
    updatePullRequestReview: recordAfterWrite(true),
  },
});

export default ReviewedCommitPlugin;
