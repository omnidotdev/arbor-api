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
 * The predicate below is each table's `selectAuth` (see `READ_RULES`), which
 * grafast adds to every select of that table, so no client input can remove it
 * and no path to the row (a nested relation, a single-row lookup, `node`) skips
 * it.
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
 * Organization ids whose rows the caller may read: their own memberships, plus
 * any workspace that owns a repository they can see, so a public repository
 * page can still show the workspace that owns it. Only the name, slug, and
 * profile fields are in the API; billing and deletion state are hidden (see
 * `SmartTag.plugin.ts`)
 */
const readableOrganizationIds = (
  userId: unknown,
  tokenRepositories: unknown,
) => sql`
  ${observerOrganizationIds(userId)}
  union
  select r.organization_id from repository r
  where r.organization_id is not null
    and ${repositoryVisibleTo(sql`r`, userId)}
    and ${withinToken(sql`r`, tokenRepositories)}`;

/** Tester application ids belonging to the caller */
const ownTesterApplicationIds = (userId: unknown) =>
  sql`select ta.id from tester_application ta where ta.user_id = ${userId as never}`;

/** Agent ids the caller may see: their own, or their workspaces' */
const visibleAgentIds = (userId: unknown) => sql`
  select a.id from agent a where (
    a.owner_id = ${userId as never}
    or a.organization_id in (${observerOrganizationIds(userId) as never})
  )`;

/**
 * Relationship type ids the caller may see: the global set plus the types
 * their workspaces define. A null `organization_id` never matches an `in`, so
 * the global arm is spelled out
 */
const visibleRelationshipTypeIds = (userId: unknown) => sql`
  select t.id from repository_relationship_type t
  where t.organization_id is null
    or t.organization_id in (${observerOrganizationIds(userId) as never})`;

type SelectAuth = ($step: PgSelectStep<any>) => void;

/**
 * Build a read rule: `<ref(row)> in (<ids(caller)>)`.
 *
 * The caller's id and token confinement are bound as placeholders on the
 * select, so the rule follows the select wherever grafast plans it (a root
 * list, a relation off another row, a single-row lookup, `node`)
 */
const readRule = (
  buildRef: (alias: unknown) => unknown,
  buildIdSet: (userId: unknown, tokenRepositories: unknown) => unknown,
): SelectAuth =>
  EXPORTABLE(
    (context, lambda, sql, TYPES, buildIdSet, buildRef): SelectAuth =>
      ($step) => {
        const $observer = context().get("observer");
        // null when unauthenticated, so every arm but `public` fails to match
        const $userId = lambda($observer, (observer) => observer?.id ?? null);
        const userId = $step.placeholder($userId, TYPES.uuid);
        const tokenRepositories = $step.placeholder(
          context().get("tokenRepositoryIds"),
          TYPES.text,
        );

        $step.where(
          sql`${buildRef($step.alias) as never} in (${buildIdSet(userId, tokenRepositories) as never})`,
        );
      },
    [context, lambda, sql, TYPES, buildIdSet, buildRef],
  );

/**
 * Table name to its read rule. A rule is the resource's `selectAuth`, which
 * grafast applies to EVERY select of that table, whichever path reaches it.
 * Wrapping only the root connections left the same rows readable from any row
 * the caller already held: `Repository.owner` hung the owner's authored pull
 * requests, stacks, agents, projects, topics and tester applications off a
 * public repository, `Repository.organization` did the same for a workspace,
 * and `pullRequest(rowId)`, `stack(rowId)`, the `*ById` lookups and `node`
 * took any id.
 *
 * `user` has no rule: a user row is a name and an avatar, reachable only
 * through relations (its root accessors are removed in `SmartTag.plugin.ts`),
 * and everything private hanging off it is scoped here. A table in the API
 * missing from this map is a gap; `RepositoryRead.plugin.test.ts` checks the
 * coverage
 */
export const READ_RULES: Record<string, SelectAuth> = {
  repository: EXPORTABLE(
    (
      context,
      lambda,
      sql,
      TYPES,
      repositoryVisibleTo,
      withinToken,
    ): SelectAuth =>
      ($step) => {
        const $observer = context().get("observer");
        const $userId = lambda($observer, (observer) => observer?.id ?? null);
        const userId = $step.placeholder($userId, TYPES.uuid);
        const tokenRepositories = $step.placeholder(
          context().get("tokenRepositoryIds"),
          TYPES.text,
        );

        $step.where(
          sql`${repositoryVisibleTo($step.alias, userId) as never} and ${withinToken($step.alias, tokenRepositories) as never}`,
        );
      },
    [context, lambda, sql, TYPES, repositoryVisibleTo, withinToken],
  ),
  // rows carrying a direct repository_id
  pull_request: readRule(direct, visibleRepositoryIds),
  stack: readRule(direct, visibleRepositoryIds),
  change: readRule(direct, visibleRepositoryIds),
  branch_protection_rule: readRule(direct, visibleRepositoryIds),
  external_dependency: readRule(direct, visibleRepositoryIds),
  merge_batch: readRule(direct, visibleRepositoryIds),
  merge_queue_entry: readRule(direct, visibleRepositoryIds),
  repository_collaborator: readRule(direct, visibleRepositoryIds),
  // rows reaching a repository through their pull request or change
  pull_request_comment: readRule(viaPullRequest, visiblePullRequestIds),
  pull_request_review: readRule(viaPullRequest, visiblePullRequestIds),
  verification_check: readRule(viaChange, visibleChangeIds),
  // the polyrepo graph. An edge is only visible when BOTH ends are
  repository_relationship: readRule(own, visibleRelationshipIds),
  repository_relationship_metadata: readRule(
    viaRelationship,
    visibleRelationshipIds,
  ),
  repository_relationship_type: readRule(own, visibleRelationshipTypeIds),
  // projects and topics have no public arm; a membership needs both its
  // project (or topic) and its repository (or pull request) visible
  project: readRule(own, visibleProjectIds),
  project_repository: readRule(own, visibleMembershipIds),
  topic: readRule(own, visibleTopicIds),
  topic_pull_request: readRule(own, visibleTopicMembershipIds),
  // not repository-derived, but the same class of cross-account read leak
  agent: readRule(own, visibleAgentIds),
  organization: readRule(own, readableOrganizationIds),
  organization_member: readRule(viaOrganization, observerOrganizationIds),
  // a token, and the repository whitelist confining it, are only its owner's
  personal_access_token: readRule(own, visibleTokenIds),
  personal_access_token_repository: readRule(viaToken, visibleTokenIds),
  tester_application: readRule(own, ownTesterApplicationIds),
};

/**
 * Authorization plugin for reading repositories and everything that hangs off
 * them.
 *
 * Two parts. The gather hook sets each table's `selectAuth` from
 * `READ_RULES`, which covers every path to a row. The one remaining plan
 * wrapper narrows `Query.organizations` to the caller's memberships (it backs
 * the workspace switcher), which is stricter than the table rule that lets a
 * public repository show its workspace.
 *
 * Mutations are unaffected: each is authorized by its own plugin, and a
 * generated mutation's payload returns the row it wrote
 */
const OrganizationsRootPlugin = wrapPlans({
  Query: {
    organizations: scopeOrganizationsToCaller,
  },
});

const RepositoryReadPlugin: GraphileConfig.Plugin = {
  ...OrganizationsRootPlugin,
  name: "RepositoryReadPlugin",
  description:
    "Scopes every GraphQL read of repository data, and the rows that hang off it, to the caller",
  gather: {
    hooks: {
      pgTables_PgResourceOptions(_info, event) {
        const rule = READ_RULES[event.pgClass.relname];
        if (rule) event.resourceOptions.selectAuth = rule;
      },
    },
  },
};

export default RepositoryReadPlugin;
