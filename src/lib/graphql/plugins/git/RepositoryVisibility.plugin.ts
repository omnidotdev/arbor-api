import { EXPORTABLE } from "graphile-export";
import { context, lambda, object } from "postgraphile/grafast";
import { extendSchema } from "postgraphile/utils";

import { setRepositoryVisibility } from "lib/repository";

import type { FieldArgs } from "postgraphile/grafast";

/**
 * `setRepositoryVisibility`: a member makes a repository they administer
 * private or public. Visibility is not part of `updateRepository`'s patch, so
 * making a workspace repository private is this mutation's only write. See
 * `setRepositoryVisibility` for the authorization rules
 */
const RepositoryVisibilityPlugin = extendSchema(() => ({
  typeDefs: /* GraphQL */ `
    """
    Input for setting a repository's visibility.
    """
    input SetRepositoryVisibilityInput {
      """
      The repository row ID.
      """
      rowId: UUID!

      """
      The visibility to set.
      """
      visibility: Visibility!
    }

    extend type Mutation {
      """
      Make a repository private or public. Takes its owner, an owner or admin
      of its workspace, or an admin collaborator. Making a workspace
      repository private must fit the workspace's plan.
      """
      setRepositoryVisibility(
        input: SetRepositoryVisibilityInput!
      ): SetWorkspaceRepositoryVisibilityPayload
    }
  `,
  objects: {
    Mutation: {
      plans: {
        setRepositoryVisibility: EXPORTABLE(
          (lambda, object, context, setRepositoryVisibility) =>
            (_$root: any, fieldArgs: FieldArgs) =>
              lambda(
                object({
                  input: fieldArgs.getRaw("input"),
                  db: context().get("db"),
                  observer: context().get("observer"),
                  organizations: context().get("organizations"),
                }),
                async (args: any) =>
                  await setRepositoryVisibility({
                    observer: args.observer ?? null,
                    organizations: args.organizations ?? [],
                    input: args.input,
                    db: args.db,
                  }),
              ),
          [lambda, object, context, setRepositoryVisibility],
        ),
      },
    },
  },
}));

export default RepositoryVisibilityPlugin;
