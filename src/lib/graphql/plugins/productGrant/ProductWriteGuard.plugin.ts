import { EXPORTABLE } from "graphile-export";
import { context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import { grantableProductFor } from "lib/auth/serviceUsers";

import type { PlanWrapperFn } from "postgraphile/utils";

/**
 * Refuse a granted product's writes to the signals that let a change land.
 *
 * A product may merge its own change once every required check passes and
 * the branch's protection rules allow it, so it must never report a check or
 * review a pull request itself. Nor may it create or rewrite a change over
 * GraphQL: its landing counts only checks of the change's commit and
 * approvals since the change's last write, and the MCP tools are where a
 * product's changes are confined to its own stacks and branches. GraphQL
 * write checks already ignore grants, but a product that is also a
 * repository collaborator would pass them; this refuses the product by
 * identity, whatever access it holds
 */
const refuseProduct = (): PlanWrapperFn =>
  EXPORTABLE(
    (context, sideEffect, grantableProductFor): PlanWrapperFn =>
      (plan) => {
        sideEffect([context().get("observer")], async ([observer]) => {
          if (grantableProductFor((observer as any) ?? null))
            throw new Error("Unauthorized");
        });

        return plan();
      },
    [context, sideEffect, grantableProductFor],
  );

const ProductWriteGuardPlugin = wrapPlans({
  Mutation: {
    createVerificationCheck: refuseProduct(),
    updateVerificationCheck: refuseProduct(),
    deleteVerificationCheck: refuseProduct(),
    createPullRequestReview: refuseProduct(),
    updatePullRequestReview: refuseProduct(),
    deletePullRequestReview: refuseProduct(),
    createChange: refuseProduct(),
    updateChange: refuseProduct(),
  },
});

export default ProductWriteGuardPlugin;
