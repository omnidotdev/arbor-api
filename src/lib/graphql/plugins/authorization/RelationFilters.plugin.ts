import { createNoRelationFiltersPlugin } from "@omnidotdev/providers/graphql";

import type { RelationFilterWhitelist } from "@omnidotdev/providers/graphql-surface";

declare global {
  namespace GraphileBuild {
    interface BehaviorStrings {
      // Registered by the aggregates preset, whose entry module does not
      // declare it
      "manyRelation:aggregates:orderBy": true;
    }
  }
}

/**
 * Relations that stay filterable, keyed `<Type>.<field>` as they appear in the
 * schema, each with the reason it is safe.
 *
 * A relation filter runs its own subquery against the related table, and that
 * subquery skips `RepositoryReadPlugin`, which scopes the fields that read a
 * table, not the subqueries a filter builds. An edge belongs here only when
 * every caller who can read the source row can also read the related row
 * through the same relation field, so the filter never tests a row its caller
 * could not read anyway. Every entry is a forward (many-to-one) relation: its
 * reverse direction, and every edge out of the related type, stays off.
 *
 * Each one backs the `@owner/slug` lookups arbor-app makes on every repository,
 * pull request, stack, merge queue and project page.
 */
export const RELATION_FILTER_WHITELIST: RelationFilterWhitelist = {
  "Repository.owner":
    "a repository's owner is readable by anyone who can read the repository (Repository.owner); UserFilter exposes only the public profile columns the User type already returns",
  "Repository.organization":
    "a repository's workspace is readable by anyone who can read the repository (the organization read rule admits the workspace of every repository the caller can see, so a public repository shows its workspace); OrganizationFilter exposes only columns the Organization type already returns",
  "PullRequest.repository":
    "a pull request is visible only when its repository is (RepositoryReadPlugin scopes pull requests by repository), and PullRequest.repository returns that repository",
  "Stack.repository":
    "a stack is visible only when its repository is (RepositoryReadPlugin scopes stacks by repository), and Stack.repository returns that repository",
  "MergeQueueEntry.repository":
    "a merge queue entry is visible only when its repository is (RepositoryReadPlugin scopes entries by repository), and MergeQueueEntry.repository returns that repository",
  "Project.owner":
    "a project's owner is readable by anyone who can read the project (Project.owner); UserFilter exposes only the public profile columns the User type already returns",
  "Project.organization":
    "a project's workspace is readable by anyone who can read the project (Project.organization); OrganizationFilter exposes only columns the Organization type already returns",
};

/**
 * Turn off filtering through relations, except the whitelisted edges above.
 *
 * Without it, `repositories(filter: { owner: { repositoriesByOwnerId: { some:
 * { name: { startsWith: "a" } } } } })` matched a public repository by its
 * owner's private repositories, so any caller could read the names (and
 * descriptions, and every other column) of repositories they cannot see, one
 * prefix at a time. Filters on a row's own columns are unaffected
 */
export const RelationFiltersPlugin = createNoRelationFiltersPlugin({
  whitelist: RELATION_FILTER_WHITELIST,
});

/**
 * Turn off ordering by an aggregate over related rows
 * (`orderBy: REPOSITORIES_BY_OWNER_ID_COUNT_DESC`). Like a relation filter,
 * the aggregate is a subquery `RepositoryReadPlugin` never sees, so ordering
 * by it ranks visible rows on hidden ones: how many private repositories an
 * owner has, or how many dependency edges a public repository has to private
 * ones. Ordering by a row's own columns is unaffected, and no client orders by
 * an aggregate
 */
export const NoRelationOrderingPlugin: GraphileConfig.Plugin = {
  name: "NoRelationOrderingPlugin",
  version: "1.0.0",
  schema: {
    entityBehavior: {
      pgCodecRelation: {
        // An override applies after every inferred behavior, including the
        // aggregate ordering the aggregates preset adds
        override: {
          provides: ["NoRelationOrderingPlugin"],
          callback: (behavior) => [
            behavior,
            "-manyRelation:aggregates:orderBy",
          ],
        },
      },
    },
  },
};
