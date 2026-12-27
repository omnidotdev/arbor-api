import { EXPORTABLE } from "graphile-export";
import { constant, context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import type { PlanWrapperFn } from "postgraphile/utils";
import type { MutationScope } from "./types";

/** Whether an update patch names the username, which no patch may change */
export const userPatchChangesUsername = (patch: unknown): boolean =>
  !!patch && typeof patch === "object" && "username" in patch;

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
      userPatchChangesUsername,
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

            // The username is the owner segment of every storage path and comes
            // only from identity provider claims. The schema hides it from
            // UserPatch (SmartTag.plugin.ts); this is the backstop
            if (userPatchChangesUsername(patch)) {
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
    [constant, context, sideEffect, propName, scope, userPatchChangesUsername],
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
