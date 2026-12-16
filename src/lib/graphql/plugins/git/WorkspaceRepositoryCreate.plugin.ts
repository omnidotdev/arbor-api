import { EXPORTABLE } from "graphile-export";
import { context, lambda, object } from "postgraphile/grafast";
import { extendSchema } from "postgraphile/utils";

import { readMemberToken, resolveProductMember } from "lib/auth/memberToken";
import { createWorkspaceRepository } from "lib/repository";

import type { FieldArgs } from "postgraphile/grafast";

/**
 * `createWorkspaceRepository`: a first-party product (e.g. Keystone) creates a
 * repository the WORKSPACE owns, on a member's behalf, and receives write on
 * that one repository as a collaborator. See `createWorkspaceRepository` for
 * the authorization rules
 */
const WorkspaceRepositoryCreatePlugin = extendSchema(() => ({
  typeDefs: /* GraphQL */ `
    """
    Input for creating a workspace repository on a member's behalf.
    """
    input CreateWorkspaceRepositoryInput {
      """
      The workspace, as its identity-provider organization id.
      """
      idpOrganizationId: String!

      """
      The repository name.
      """
      name: String!

      """
      The repository slug (URL-friendly name).
      """
      slug: String!

      """
      Optional description.
      """
      description: String

      """
      Visibility (public or private). Defaults to public.
      """
      visibility: Visibility
    }

    extend type Mutation {
      """
      Create (or find) a repository owned by a workspace, for a first-party
      product acting with a member's token (sent in the X-Arbor-Member-Token
      header). The product is granted write on this repository only.
      """
      createWorkspaceRepository(
        input: CreateWorkspaceRepositoryInput!
      ): CreateRepositoryWithGitPayload
    }
  `,
  objects: {
    Mutation: {
      plans: {
        createWorkspaceRepository: EXPORTABLE(
          (
            lambda,
            object,
            context,
            createWorkspaceRepository,
            resolveProductMember,
            readMemberToken,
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

                  return await createWorkspaceRepository({
                    observer,
                    memberToken: readMemberToken(
                      request as Request | undefined,
                    ),
                    input,
                    db,
                    resolveMember: (token) =>
                      resolveProductMember(observer, token),
                  });
                },
              );
            },
          [
            lambda,
            object,
            context,
            createWorkspaceRepository,
            resolveProductMember,
            readMemberToken,
          ],
        ),
      },
    },
  },
}));

export default WorkspaceRepositoryCreatePlugin;
