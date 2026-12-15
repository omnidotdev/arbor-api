import { EXPORTABLE } from "graphile-export";
import { context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import { getDefaultOrganization } from "lib/auth/organizations";

import type { PlanWrapperFn } from "postgraphile/utils";
import type { MutationScope } from "./types";

/**
 * Validate organization permissions.
 *
 * - Create: User must belong to the specified organization in IDP
 * - Update: Admin+ of the workspace in Warden (see lib/authz/organizationChange)
 * - Delete, or an update that sets the deletion marker: Owner in Warden
 *
 * NOTE: Functions that use native globals (fetch, AbortSignal) are imported
 * dynamically inside sideEffect to avoid graphile-export serialization issues.
 */
const validatePermissions = (propName: string, scope: MutationScope) =>
  EXPORTABLE(
    (
      context,
      sideEffect,
      getDefaultOrganization,
      propName,
      scope,
    ): PlanWrapperFn =>
      (plan, _, fieldArgs) => {
        // Update and delete read the whole input: the row id names the
        // organization and an update's patch may soft-delete it
        const $input = fieldArgs.getRaw(
          scope === "create" ? ["input", propName] : ["input"],
        );
        const $observer = context().get("observer");
        const $organizations = context().get("organizations");
        const $authzCache = context().get("authzCache");
        const $db = context().get("db");

        sideEffect(
          [$input, $observer, $organizations, $authzCache, $db],
          async ([input, observer, organizations, authzCache, db]) => {
            if (!observer) throw new Error("Unauthorized");

            if (scope === "create") {
              // For create, validate org is specified or use default
              const orgInput = input as {
                idpOrganizationId?: string;
              };

              const targetOrgId =
                orgInput.idpOrganizationId ??
                getDefaultOrganization(organizations)?.id;

              if (!targetOrgId) {
                throw new Error("No workspace available");
              }

              // The caller must belong to the organization they register. An
              // existence check alone let anyone claim another workspace's
              // Arbor organization row and the details it carries
              const isMember = organizations.some(
                (org: { id: string }) => org.id === targetOrgId,
              );
              if (!isMember) throw new Error("Unauthorized");

              // Validate org exists in IDP (fail-open if IDP unavailable)
              // Dynamic import to avoid graphile-export serialization issues
              const { validateOrgExists } = await import("lib/idp/validateOrg");
              const orgExists = await validateOrgExists(targetOrgId);
              if (!orgExists) {
                throw new Error("Workspace not found in identity provider");
              }

              // Org ID is valid, allow organization record creation
            } else {
              // Dynamic import: the Warden check uses native globals that
              // graphile-export cannot serialize
              const { mayChangeOrganization, patchDeletesOrganization } =
                await import("lib/authz/organizationChange");
              const { [propName]: organizationId, patch } = (input ??
                {}) as Record<string, unknown>;

              const allowed = await mayChangeOrganization({
                db,
                observer,
                organizations,
                organizationId:
                  typeof organizationId === "string" ? organizationId : "",
                change:
                  scope === "delete" || patchDeletesOrganization(patch)
                    ? "delete"
                    : "update",
                authzCache,
              });
              if (!allowed) throw new Error("Unauthorized");
            }
          },
        );

        return plan();
      },
    [context, sideEffect, getDefaultOrganization, propName, scope],
  );

/**
 * Authorization plugin for organizations.
 *
 * - Create: Any authenticated user (with org membership validation)
 * - Update: Admin+ role required
 * - Delete, or soft-delete through an update: Owner only
 */
const OrganizationPlugin = wrapPlans({
  Mutation: {
    createOrganization: validatePermissions("organization", "create"),
    updateOrganization: validatePermissions("rowId", "update"),
    deleteOrganization: validatePermissions("rowId", "delete"),
  },
});

export default OrganizationPlugin;
