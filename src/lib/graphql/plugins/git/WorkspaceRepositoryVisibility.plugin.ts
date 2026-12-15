import { EXPORTABLE } from "graphile-export";
import { context, lambda, object } from "postgraphile/grafast";
import { extendSchema } from "postgraphile/utils";

import { resolveUserFromToken } from "lib/auth/resolveUserFromToken";
import { setWorkspaceRepositoryVisibility } from "lib/repository";

import type { FieldArgs } from "postgraphile/grafast";

/**
 * Header carrying the member's own access token, as for
 * `createWorkspaceRepository`: a header rather than an input field, so the
 * token never sits in GraphQL variables
 */
const MEMBER_TOKEN_HEADER = "x-arbor-member-token";

/**
 * `setWorkspaceRepositoryVisibility`: a first-party product (e.g. Keystone)
 * makes a repository it manages private or public, for a member who is an
 * owner or admin of the workspace. See `setWorkspaceRepositoryVisibility` for
 * the authorization rules
 */
const WorkspaceRepositoryVisibilityPlugin = extendSchema(() => ({
  typeDefs: /* GraphQL */ `
    """
    Input for setting a workspace repository's visibility on a member's behalf.
    """
    input SetWorkspaceRepositoryVisibilityInput {
      """
      The workspace the repository is in, as its identity-provider organization id.
      """
      idpOrganizationId: String!

      """
      The repository slug.
      """
      slug: String!

      """
      The visibility to set.
      """
      visibility: Visibility!
    }

    """
    Result of setting a workspace repository's visibility.
    """
    type SetWorkspaceRepositoryVisibilityPayload {
      """
      The repository row ID.
      """
      rowId: UUID

      """
      The repository slug.
      """
      slug: String

      """
      The repository's visibility after the change.
      """
      visibility: Visibility

      """
      Error message, if the change failed.
      """
      error: String
    }

    extend type Mutation {
      """
      Make a repository a first-party product manages private or public, for a
      member (token in the X-Arbor-Member-Token header) who is an owner or
      admin of its workspace. Making it private must fit the workspace's plan.
      """
      setWorkspaceRepositoryVisibility(
        input: SetWorkspaceRepositoryVisibilityInput!
      ): SetWorkspaceRepositoryVisibilityPayload
    }
  `,
  objects: {
    Mutation: {
      plans: {
        setWorkspaceRepositoryVisibility: EXPORTABLE(
          (
            lambda,
            object,
            context,
            setWorkspaceRepositoryVisibility,
            resolveUserFromToken,
            MEMBER_TOKEN_HEADER,
          ) =>
            (_$root: any, fieldArgs: FieldArgs) => {
              const $input = fieldArgs.getRaw("input");
              const $db = context().get("db");
              const $observer = context().get("observer");
              const $request = context().get("request");

              return lambda(
                object({
                  input: $input,
                  db: $db,
                  observer: $observer,
                  request: $request,
                }),
                async (args: any) => {
                  const { input, db, observer, request } = args;

                  return await setWorkspaceRepositoryVisibility({
                    observer,
                    memberToken:
                      (request as Request | undefined)?.headers
                        .get(MEMBER_TOKEN_HEADER)
                        ?.replace(/^Bearer\s+/i, "")
                        .trim() || null,
                    input,
                    db,
                    resolveMember: (token) => resolveUserFromToken(token),
                  });
                },
              );
            },
          [
            lambda,
            object,
            context,
            setWorkspaceRepositoryVisibility,
            resolveUserFromToken,
            MEMBER_TOKEN_HEADER,
          ],
        ),
      },
    },
  },
}));

export default WorkspaceRepositoryVisibilityPlugin;
