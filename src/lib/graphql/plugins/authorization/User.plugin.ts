import { EXPORTABLE } from "graphile-export";
import { constant, context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import type { PlanWrapperFn } from "postgraphile/utils";
import type { MutationScope } from "./types";

/**
 * The columns only the server writes: who the account is, and when it was
 * created and changed
 */
const SERVER_OWNED_COLUMNS = [
  "rowId",
  "id",
  "identityProviderId",
  "username",
  "email",
  "createdAt",
  "updatedAt",
];

/** Whether an update patch names a column that only the server writes */
export const userPatchChangesServerColumn = EXPORTABLE(
  (SERVER_OWNED_COLUMNS) =>
    (patch: unknown): boolean =>
      !!patch &&
      typeof patch === "object" &&
      SERVER_OWNED_COLUMNS.some((column) => column in patch),
  [SERVER_OWNED_COLUMNS],
);

/**
 * Validate user permissions.
 *
 * Users can only modify themselves (self-only operations).
 * - Create: Blocked (users are created via OAuth flow)
 * - Update: Self-only
 * - Delete: Blocked here too (accounts are deleted only through the identity
 *   service; see ServerOnlyMutations.plugin.ts)
 */
const validatePermissions = (propName: string, scope: MutationScope) =>
  EXPORTABLE(
    (
      constant,
      context,
      sideEffect,
      propName,
      scope,
      userPatchChangesServerColumn,
    ): PlanWrapperFn =>
      (plan, _, fieldArgs) => {
        const $input = fieldArgs.getRaw(["input", propName]);
        const $patch =
          scope === "update"
            ? fieldArgs.getRaw(["input", "patch"])
            : constant(null);
        const $observer = context().get("observer");

        sideEffect(
          [$input, $patch, $observer],
          async ([input, patch, observer]) => {
            if (!observer) throw new Error("Unauthorized");

            // These come only from identity provider claims and the server. The
            // schema hides them from UserPatch (SmartTag.plugin.ts); this is
            // the backstop
            if (userPatchChangesServerColumn(patch)) {
              throw new Error("Unauthorized");
            }

            // Users cannot be created via GraphQL - they are created via OAuth
            if (scope === "create") {
              throw new Error("Unauthorized");
            }

            // Users can only update/delete themselves
            if (scope === "update" || scope === "delete") {
              if (input !== observer.id) {
                throw new Error("Unauthorized");
              }
            }
          },
        );

        return plan();
      },
    [
      constant,
      context,
      sideEffect,
      propName,
      scope,
      userPatchChangesServerColumn,
    ],
  );

/**
 * Authorization plugin for users.
 *
 * Enforces self-only access: users can only modify their own profile.
 */
const UserPlugin = wrapPlans({
  Mutation: {
    createUser: validatePermissions("user", "create"),
    updateUser: validatePermissions("rowId", "update"),
  },
});

export default UserPlugin;
