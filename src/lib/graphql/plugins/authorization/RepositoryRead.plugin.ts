import { EXPORTABLE } from "graphile-export";
import { TYPES } from "postgraphile/@dataplan/pg";
import { context, lambda } from "postgraphile/grafast";
import { sql } from "postgraphile/pg-sql2";
import { wrapPlans } from "postgraphile/utils";

import type { PgSelectStep } from "postgraphile/@dataplan/pg";
import type { PlanWrapperFn } from "postgraphile/utils";

/**
 * Read authorization for repositories.
 *
 * The generated connections accept a client-supplied `filter`, which is a
 * convenience and not a boundary: omitting it returns every row. Without a
 * mandatory predicate any authenticated caller could enumerate private
 * repositories, and because `GitTypes.plugin.ts` hangs `ref`, `refs`,
 * `defaultBranchRef` and `commit` off `Repository`, reaching the row is enough
 * to read the source it points at.
 *
 * The predicate below is injected onto the underlying select so no client input
 * can remove it, mirroring `scopeToObserver` in
 * `personalAccessToken/PersonalAccessToken.plugin.ts`.
 *
 * Visibility mirrors `canReadRepository` in `lib/git/gitAccess.ts`, which is the
 * equivalent gate on the Smart-HTTP side: public to everyone, otherwise owner
 * (of a personal repository), collaborator (any permission), or a member of the
 * owning organization. A workspace repository's recorded owner reads it as a
 * member, so leaving the workspace ends it.
 *
 * The organization arm reads `organization_member`, the membership mirror. Until
 * that table existed, membership lived only in IDP session claims and could not
 * be expressed in SQL at all, which is why this predicate was not previously
 * writable. It is a cache with a freshness window, and the arm deliberately does
 * NOT require `synced_at` to be recent: read access is the more forgiving of the
 * two uses, and requiring freshness would make a signed-in user's own
 * repository list flicker as the mirror aged. Write paths remain gated by
 * `canWriteRepository`, which uses the claims directly.
 */
/**
 * SQL narrowing a repository alias to a confined token's repositories.
 *
 * `tokenRepositories` is the `tokenRepositoryIds` context value: a Postgres
 * array literal for a token confined to repositories, or null for every other
 * credential (which leaves the visible set as it is). A token confined to no
 * repository gives `{}`, which matches nothing. Without it a confined token's
 * connections returned every repository its owner could see, so the confinement
 * the git transport and MCP enforce did not hold over GraphQL.
 */
const withinToken = (alias: unknown, tokenRepositories: unknown) => sql`(
  ${tokenRepositories as never}::text is null
  or ${alias as never}.id = any((${tokenRepositories as never})::uuid[])
)`;

/**
 * SQL deciding whether the caller may see the repository at `alias`: public,
 * a personal repository they own, one they collaborate on, one in a workspace
 * they are a member of (the `organization_member` mirror), or, for a product's
 * service user, one it holds an active grant on.
 *
 * The one definition of "visible", shared by the repository connections and
 * every row that hangs off a repository, so the two cannot drift
 * @internal Exported for the database-backed membership tests
 */
export const repositoryVisibleTo = (alias: unknown, userId: unknown) => sql`(
  ${alias as never}.visibility = 'public'
  or (${alias as never}.owner_id = ${userId as never} and ${alias as never}.organization_id is null)
  or exists (
    select 1 from repository_collaborator rc
    where rc.repository_id = ${alias as never}.id and rc.user_id = ${userId as never}
  )
  or exists (
    select 1 from product_repository_grant prg
    where prg.repository_id = ${alias as never}.id
      and prg.service_user_id = ${userId as never}
      and prg.revoked_at is null
  )
  or exists (
    select 1 from organization_member om
    where om.organization_id = ${alias as never}.organization_id
      and om.user_id = ${userId as never}
  )
)`;

/** SQL for the set of repository ids the caller may see */
const visibleRepositoryIds = (
  userId: unknown,
  tokenRepositories: unknown,
) => sql`
  select r.id from repository r
  where ${repositoryVisibleTo(sql`r`, userId)}
    and ${withinToken(sql`r`, tokenRepositories)}`;

const scopeToVisible = EXPORTABLE(
  (
    context,
    lambda,
    sql,
    TYPES,
    withinToken,
    repositoryVisibleTo,
  ): PlanWrapperFn =>
    (plan) => {
      const $connection = plan();
      const $select = (
        $connection as unknown as { getSubplan(): PgSelectStep }
      ).getSubplan();

      const $observer = context().get("observer");
      // null when unauthenticated, so every arm but `public` fails to match
      const $userId = lambda($observer, (observer) => observer?.id ?? null);
      const userId = $select.placeholder($userId, TYPES.uuid);
      const tokenRepositories = $select.placeholder(
        context().get("tokenRepositoryIds"),
        TYPES.text,
      );
      const alias = $select.alias;

      $select.where(
        sql`${repositoryVisibleTo(alias, userId) as never} and ${withinToken(alias, tokenRepositories) as never}`,
      );

      return $connection;
    },
  [context, lambda, sql, TYPES, withinToken, repositoryVisibleTo],
);

/**
 * Scope a connection whose rows carry a repository reference.
 *
 * `column` is the path from the row to a repository id: either the column
 * itself, or a subquery for rows that reach a repository indirectly (a comment
 * through its pull request, a verification check through its change).
 *
 * Without this, pull request titles, descriptions, review bodies, and comment
 * text from private repositories are readable, and `repositoryId` on a pull
 * request hands out the id needed to try the singular accessor.
 */
const scopeByRepository = (
  buildRef: (alias: unknown) => unknown,
  buildIdSet: (
    userId: unknown,
    tokenRepositories: unknown,
  ) => unknown = visibleRepositoryIds,
) =>
  EXPORTABLE(
    (context, lambda, sql, TYPES, buildIdSet, buildRef): PlanWrapperFn =>
      (plan) => {
        const $connection = plan();
        const $select = (
          $connection as unknown as { getSubplan(): PgSelectStep }
        ).getSubplan();

        const $observer = context().get("observer");
        const $userId = lambda($observer, (observer) => observer?.id ?? null);
        const userId = $select.placeholder($userId, TYPES.uuid);
        const tokenRepositories = $select.placeholder(
          context().get("tokenRepositoryIds"),
          TYPES.text,
        );

        $select.where(
          sql`${buildRef($select.alias) as never} in (${buildIdSet(userId, tokenRepositories) as never})`,
        );

        return $connection;
      },
    [context, lambda, sql, TYPES, buildIdSet, buildRef],
  );

/** Rows with a direct repository_id column */
const direct = (alias: unknown) => sql`${alias as never}.repository_id`;

/**
 * Rows reaching a repository through their pull request.
 *
 * Shaped as `<column> in (subquery)` rather than a correlated subquery on the
 * left of the comparison, matching `direct`, which is the form known to apply.
 */
const viaPullRequest = (alias: unknown) =>
  sql`${alias as never}.pull_request_id`;

/** Rows reaching a repository through their change */
const viaChange = (alias: unknown) => sql`${alias as never}.change_id`;

/** Pull request ids belonging to repositories the caller may see */
const visiblePullRequestIds = (userId: unknown, tokenRepositories: unknown) =>
  sql`select pr.id from pull_request pr where pr.repository_id in (${visibleRepositoryIds(userId, tokenRepositories)})`;

/** Change ids belonging to repositories the caller may see */
const visibleChangeIds = (userId: unknown, tokenRepositories: unknown) =>
  sql`select c.id from change c where c.repository_id in (${visibleRepositoryIds(userId, tokenRepositories)})`;

/** The row's own primary key, for connections scoped by an id set over themselves */
const own = (alias: unknown) => sql`${alias as never}.id`;

/** Rows reaching their scope through a repository relationship */
const viaRelationship = (alias: unknown) =>
  sql`${alias as never}.relationship_id`;

/** Rows reaching their scope through a personal access token */
const viaToken = (alias: unknown) =>
  sql`${alias as never}.personal_access_token_id`;

/** Rows reaching their scope through an organization */
const viaOrganization = (alias: unknown) =>
  sql`${alias as never}.organization_id`;

/**
 * Project ids the caller may see.
 *
 * A project aggregates repositories, so its name and description describe work
 * that may be entirely private. Visibility is ownership or membership of the
 * owning organization, matching agents; there is no public project.
 */
const visibleProjectIds = (userId: unknown) => sql`
  select p.id from project p where (
    p.owner_id = ${userId as never}
    or exists (
      select 1 from organization_member om
      where om.organization_id = p.organization_id and om.user_id = ${userId as never}
    )
  )`;

/**
 * Topic ids the caller may see.
 *
 * A topic is a cross-repository change set; like a project it groups private
 * work, so visibility is ownership or membership of the owning organization,
 * with no public topic.
 */
const visibleTopicIds = (userId: unknown) => sql`
  select t.id from topic t where (
    t.owner_id = ${userId as never}
    or exists (
      select 1 from organization_member om
      where om.organization_id = t.organization_id and om.user_id = ${userId as never}
    )
  )`;

/**
 * Relationship ids where BOTH ends are visible.
 *
 * The dependency graph is the product, so an edge leaks the existence of a
 * private repository at either end and the id needed to try reaching it. An edge
 * from a public repository to a private one must not be readable.
 */
const visibleRelationshipIds = (
  userId: unknown,
  tokenRepositories: unknown,
) => sql`
  select rr.id from repository_relationship rr
  where rr.source_repository_id in (${visibleRepositoryIds(userId, tokenRepositories)})
    and rr.target_repository_id in (${visibleRepositoryIds(userId, tokenRepositories)})`;

/**
 * Membership ids where BOTH the project and the repository are visible.
 *
 * A `project_repository` row carries `repository_id`, and
 * `ProjectRepository.repository` is a single-row relation that cannot be
 * planner-filtered, so a private repository pinned to a project the caller can
 * see would leak its existence and name through that relation. Requiring both
 * ends closes it, mirroring the both-ends rule the relationship graph uses.
 */
const visibleMembershipIds = (
  userId: unknown,
  tokenRepositories: unknown,
) => sql`
  select pr.id from project_repository pr
  where pr.project_id in (${visibleProjectIds(userId)})
    and pr.repository_id in (${visibleRepositoryIds(userId, tokenRepositories)})`;

/**
 * Topic-membership ids where BOTH the topic and the pull request are visible.
 *
 * A topic membership carries a pull_request_id, and a private pull request (one
 * in a repository the caller cannot see) must not leak through it, so both the
 * topic and the pull request's repository must be visible.
 */
const visibleTopicMembershipIds = (
  userId: unknown,
  tokenRepositories: unknown,
) => sql`
  select tpr.id from topic_pull_request tpr
  where tpr.topic_id in (${visibleTopicIds(userId)})
    and tpr.pull_request_id in (${visiblePullRequestIds(userId, tokenRepositories)})`;

/** Personal access token ids belonging to the caller */
const visibleTokenIds = (userId: unknown) =>
  sql`select pat.id from personal_access_token pat where pat.user_id = ${userId as never}`;

/** Organization ids the caller belongs to */
const observerOrganizationIds = (userId: unknown) =>
  sql`select om.organization_id from organization_member om where om.user_id = ${userId as never}`;

/**
 * Scope the agents connection to the caller's own agents.
 *
 * An agent record carries its owner and the model and vendor it runs on, so an
 * unscoped list tells any caller who is running which agents where. Visibility
 * is ownership or membership of the owning organization; there is no public
 * agent, so there is no `public` arm here.
 */
const scopeAgentsToCaller = EXPORTABLE(
  (context, lambda, sql, TYPES): PlanWrapperFn =>
    (plan) => {
      const $connection = plan();
      const $select = (
        $connection as unknown as { getSubplan(): PgSelectStep }
      ).getSubplan();

      const $observer = context().get("observer");
      const $userId = lambda($observer, (observer) => observer?.id ?? null);
      const userId = $select.placeholder($userId, TYPES.uuid);

      $select.where(
        sql`(
          ${$select.alias}.owner_id = ${userId}
          or exists (
            select 1 from organization_member om
            where om.organization_id = ${$select.alias}.organization_id
              and om.user_id = ${userId}
          )
        )`,
      );

      return $connection;
    },
  [context, lambda, sql, TYPES],
);

/**
 * Scope relationship types to the global set plus the caller's organizations.
 *
 * A type is either global (`organization_id` null, shared by everyone) or
 * defined by an organization, and an organization's taxonomy is not public.
 * Cannot use the `in (subquery)` form the other wrappers share, because a null
 * `organization_id` never matches an `in` and the global types would vanish.
 */
const scopeRelationshipTypesToCaller = EXPORTABLE(
  (context, lambda, sql, TYPES, observerOrganizationIds): PlanWrapperFn =>
    (plan) => {
      const $connection = plan();
      const $select = (
        $connection as unknown as { getSubplan(): PgSelectStep }
      ).getSubplan();

      const $observer = context().get("observer");
      const $userId = lambda($observer, (observer) => observer?.id ?? null);
      const userId = $select.placeholder($userId, TYPES.uuid);

      $select.where(
        sql`(
          ${$select.alias}.organization_id is null
          or ${$select.alias}.organization_id in (${observerOrganizationIds(userId) as never})
        )`,
      );

      return $connection;
    },
  [context, lambda, sql, TYPES, observerOrganizationIds],
);

/**
 * Scope the organizations connection to the caller's memberships.
 *
 * An organization exists in Arbor only because someone created it, so its
 * existence is not public information. Scoping the root connection does not
 * affect the `Repository.organization` relation, so a public repository page
 * can still show the organization that owns it.
 *
 * This also matches what the app wants: the connection backs the workspace
 * switcher, which should only ever list organizations the caller belongs to.
 */
const scopeOrganizationsToCaller = EXPORTABLE(
  (context, lambda, sql, TYPES): PlanWrapperFn =>
    (plan) => {
      const $connection = plan();
      const $select = (
        $connection as unknown as { getSubplan(): PgSelectStep }
      ).getSubplan();

      const $observer = context().get("observer");
      const $userId = lambda($observer, (observer) => observer?.id ?? null);
      const userId = $select.placeholder($userId, TYPES.uuid);

      $select.where(
        sql`exists (
          select 1 from organization_member om
          where om.organization_id = ${$select.alias}.id
            and om.user_id = ${userId}
        )`,
      );

      return $connection;
    },
  [context, lambda, sql, TYPES],
);

/**
 * Authorization plugin for reading repositories.
 *
 * Covers every field in the schema whose type is `RepositoryConnection`:
 * `Query.repositories`, `Organization.repositories`, and
 * `User.repositoriesByOwnerId`. Scoping only the root would leave the nested
 * paths open, which reads as fixed while it is not.
 *
 * Singular `repository: Repository` fields (on `PullRequest`, `Stack`, and
 * others) are traversals from a row the caller already holds, so they are only
 * as protected as the connection that produced that row. Those connections
 * still need their own scoping; see
 * `plans/2026-07-29-arbor-graphql-read-authorization.md`.
 */
const RepositoryReadPlugin = wrapPlans({
  Query: {
    repositories: scopeToVisible,
    // rows carrying a direct repository_id, scoped by the same visible set
    pullRequests: scopeByRepository(direct),
    stacks: scopeByRepository(direct),
    changes: scopeByRepository(direct),
    pullRequestComments: scopeByRepository(
      viaPullRequest,
      visiblePullRequestIds,
    ),
    pullRequestReviews: scopeByRepository(
      viaPullRequest,
      visiblePullRequestIds,
    ),
    verificationChecks: scopeByRepository(viaChange, visibleChangeIds),
    // more rows carrying a direct repository_id
    externalDependencies: scopeByRepository(direct),
    mergeBatches: scopeByRepository(direct),
    mergeQueueEntries: scopeByRepository(direct),
    repositoryCollaborators: scopeByRepository(direct),
    // the polyrepo graph. An edge is only visible when BOTH ends are
    projects: scopeByRepository(own, visibleProjectIds),
    // a membership is only visible when BOTH its project and its repository are
    projectRepositories: scopeByRepository(own, visibleMembershipIds),
    // cross-repo topics, scoped like projects; a membership needs both the topic
    // and the pull request visible, so a private PR never leaks through it
    topics: scopeByRepository(own, visibleTopicIds),
    topicPullRequests: scopeByRepository(own, visibleTopicMembershipIds),
    repositoryRelationships: scopeByRepository(own, visibleRelationshipIds),
    repositoryRelationshipMetadata: scopeByRepository(
      viaRelationship,
      visibleRelationshipIds,
    ),
    repositoryRelationshipTypes: scopeRelationshipTypesToCaller,
    // a token's repository whitelist is only the token owner's business
    personalAccessTokenRepositories: scopeByRepository(
      viaToken,
      visibleTokenIds,
    ),
    // not repository-derived, but the same class of cross-account read leak
    agents: scopeAgentsToCaller,
    organizations: scopeOrganizationsToCaller,
    organizationMembers: scopeByRepository(
      viaOrganization,
      observerOrganizationIds,
    ),
  },
  Organization: {
    repositories: scopeToVisible,
  },
  User: {
    repositoriesByOwnerId: scopeToVisible,
  },
  Project: {
    // the nested path the project page reads; same both-ends rule as the root
    projectRepositories: scopeByRepository(own, visibleMembershipIds),
  },
});

export default RepositoryReadPlugin;
