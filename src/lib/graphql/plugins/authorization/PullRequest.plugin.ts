import { EXPORTABLE } from "graphile-export";
import { context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import {
  loadRepositoryStanding,
  standingWrites,
} from "lib/auth/repositoryAuthority";
import {
  authorizePullRequestDelete,
  authorizePullRequestUpdate,
} from "./generatedMutationAuthorization";
import { guardMutation } from "./guardMutation";

import type { RoleClaim } from "lib/auth/repositoryAuthority";
import type { InsertPullRequest } from "lib/db/schema";
import type { PlanWrapperFn } from "postgraphile/utils";

/**
 * Whether a user may write a repository: administer it (see
 * `administersRepository`), or collaborate with write or admin
 */
const hasWriteAccess = async (
  db: typeof import("lib/db/db").dbPool,
  repositoryId: string,
  userId: string,
  organizations: RoleClaim[] | null | undefined,
): Promise<boolean> =>
  standingWrites(
    await loadRepositoryStanding(db, repositoryId, userId, organizations),
  );

/**
 * Validate pull request creation: any user with write access to the repository
 */
const validatePullRequestCreate = EXPORTABLE(
  (context, sideEffect, hasWriteAccess): PlanWrapperFn =>
    (plan, _, fieldArgs) => {
      const $input = fieldArgs.getRaw(["input", "pullRequest"]);
      const $observer = context().get("observer");
      const $organizations = context().get("organizations");
      const $db = context().get("db");

      sideEffect(
        [$input, $observer, $organizations, $db],
        async ([input, observer, organizations, db]) => {
          if (!observer) throw new Error("Unauthorized");

          const repositoryId = (input as InsertPullRequest).repositoryId;

          const canWrite = await hasWriteAccess(
            db,
            repositoryId,
            observer.id,
            organizations,
          );
          if (!canWrite) throw new Error("Unauthorized");
        },
      );

      return plan();
    },
  [context, sideEffect, hasWriteAccess],
);

/**
 * Authorization plugin for pull requests.
 *
 * - Create: any user with write access to the repository
 * - Update: a repository admin, or the author while they can still write
 * - Delete: the repository owner, or the author while they can still write
 *
 * Review and comment authorization live in their own plugins
 * (PullRequestReview.plugin.ts / PullRequestComment.plugin.ts).
 */
const PullRequestPlugin = wrapPlans({
  Mutation: {
    createPullRequest: validatePullRequestCreate,
    updatePullRequest: guardMutation(
      [["input", "rowId"]],
      authorizePullRequestUpdate,
    ),
    deletePullRequest: guardMutation(
      [["input", "rowId"]],
      authorizePullRequestDelete,
    ),
  },
});

export default PullRequestPlugin;
