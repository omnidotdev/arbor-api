import { EXPORTABLE } from "graphile-export";
import { context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import {
  authorizePullRequestDelete,
  authorizePullRequestUpdate,
} from "./generatedMutationAuthorization";
import { guardMutation } from "./guardMutation";

import type { InsertPullRequest } from "lib/db/schema";
import type { PlanWrapperFn } from "postgraphile/utils";

/**
 * Check if user has write access to a repository.
 */
const hasWriteAccess = async (
  db: typeof import("lib/db/db").dbPool,
  repositoryId: string,
  userId: string,
): Promise<boolean> => {
  const repository = await db.query.repositoryTable.findFirst({
    where: (table, { eq }) => eq(table.id, repositoryId),
    with: {
      collaborators: {
        where: (table, { eq }) => eq(table.userId, userId),
      },
    },
  });

  if (!repository) return false;

  const isOwner = repository.ownerId === userId;
  const collaborator = repository.collaborators[0];
  const hasWritePermission =
    collaborator?.permission === "write" ||
    collaborator?.permission === "admin";

  return isOwner || hasWritePermission;
};

/**
 * Validate pull request creation: any user with write access to the repository
 */
const validatePullRequestCreate = EXPORTABLE(
  (context, sideEffect, hasWriteAccess): PlanWrapperFn =>
    (plan, _, fieldArgs) => {
      const $input = fieldArgs.getRaw(["input", "pullRequest"]);
      const $observer = context().get("observer");
      const $db = context().get("db");

      sideEffect([$input, $observer, $db], async ([input, observer, db]) => {
        if (!observer) throw new Error("Unauthorized");

        const repositoryId = (input as InsertPullRequest).repositoryId;

        const canWrite = await hasWriteAccess(db, repositoryId, observer.id);
        if (!canWrite) throw new Error("Unauthorized");
      });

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
