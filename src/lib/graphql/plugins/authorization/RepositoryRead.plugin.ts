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
 * service user, one it holds an active grant on. Never one in a workspace
 * marked deleted (`deleted_organization`).
 *
 * The one definition of "visible", shared by the repository connections and
 * every row that hangs off a repository, so the two cannot drift
 * @internal Exported for the database-backed membership tests
 */
export const repositoryVisibleTo = (alias: unknown, userId: unknown) => sql`(
  ${alias as never}.organization_id is null
  or ${alias as never}.organization_id not in (select id from deleted_organization)
) and (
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

/**
 * SQL deciding whether the caller may read the row at `alias`.
 *
 * `userId` and `tokenRepositories` are the caller's placeholders (see
 * `readRule`). Every predicate is correlated to the row: it reaches the row's
 * parent by primary key (or, for an organization, through the
 * `repository.organization_id` index), so Postgres checks the rows a query
 * returns instead of building the caller's whole visible set first
 */
type ReadPredicate = (
  alias: unknown,
  userId: unknown,
  tokenRepositories: unknown,
) => unknown;

/** A repository the caller may see, within their token's confinement */
const repositoryReadable: ReadPredicate = (alias, userId, tokenRepositories) =>
  sql`(${repositoryVisibleTo(alias, userId) as never} and ${withinToken(alias, tokenRepositories) as never})`;

/** Rows whose `column` points at a repository the caller may read */
const viaRepository =
  (column: string): ReadPredicate =>
  (alias, userId, tokenRepositories) =>
    sql`exists (
    select 1 from repository r
    where r.id = ${alias as never}.${sql.identifier(column)}
      and ${repositoryReadable(sql`r`, userId, tokenRepositories) as never}
  )`;

/** Rows with a direct repository_id column */
const direct = viaRepository("repository_id");

/** Rows reaching a repository through their pull request */
const viaPullRequest: ReadPredicate = (alias, userId, tokenRepositories) =>
  sql`exists (
    select 1 from pull_request pr
    where pr.id = ${alias as never}.pull_request_id
      and ${direct(sql`pr`, userId, tokenRepositories) as never}
  )`;

/** Rows reaching a repository through their change */
const viaChange: ReadPredicate = (alias, userId, tokenRepositories) =>
  sql`exists (
    select 1 from change c
    where c.id = ${alias as never}.change_id
      and ${direct(sql`c`, userId, tokenRepositories) as never}
  )`;

/** Rows whose organization_id is a workspace the caller belongs to */
const inCallerOrganization = (alias: unknown, userId: unknown) => sql`exists (
  select 1 from organization_member om
  where om.organization_id = ${alias as never}.organization_id
    and om.user_id = ${userId as never}
)`;

/**
 * A project the caller may see.
 *
 * A project aggregates repositories, so its name and description describe work
 * that may be entirely private. Visibility is ownership or membership of the
 * owning organization, matching agents; there is no public project.
 */
const projectReadable: ReadPredicate = (alias, userId) => sql`(
  ${alias as never}.owner_id = ${userId as never}
  or ${inCallerOrganization(alias, userId) as never}
)`;

/**
 * A topic the caller may see.
 *
 * A topic is a cross-repository change set; like a project it groups private
 * work, so visibility is ownership or membership of the owning organization,
 * with no public topic.
 */
const topicReadable: ReadPredicate = (alias, userId) => sql`(
  ${alias as never}.owner_id = ${userId as never}
  or ${inCallerOrganization(alias, userId) as never}
)`;

/**
 * A relationship whose BOTH ends are visible.
 *
 * The dependency graph is the product, so an edge leaks the existence of a
 * private repository at either end and the id needed to try reaching it. An edge
 * from a public repository to a private one must not be readable.
 */
const relationshipReadable: ReadPredicate = (
  alias,
  userId,
  tokenRepositories,
) => sql`(
  ${viaRepository("source_repository_id")(alias, userId, tokenRepositories) as never}
  and ${viaRepository("target_repository_id")(alias, userId, tokenRepositories) as never}
)`;

/** Rows reaching their scope through a repository relationship */
const viaRelationship: ReadPredicate = (alias, userId, tokenRepositories) =>
  sql`exists (
    select 1 from repository_relationship rr
    where rr.id = ${alias as never}.relationship_id
      and ${relationshipReadable(sql`rr`, userId, tokenRepositories) as never}
  )`;

/**
 * A project membership whose BOTH project and repository are visible.
 *
 * A `project_repository` row carries `repository_id`, and
 * `ProjectRepository.repository` is a single-row relation that cannot be
 * planner-filtered, so a private repository pinned to a project the caller can
 * see would leak its existence and name through that relation. Requiring both
 * ends closes it, mirroring the both-ends rule the relationship graph uses.
 */
const projectMembershipReadable: ReadPredicate = (
  alias,
  userId,
  tokenRepositories,
) => sql`(
  exists (
    select 1 from project p
    where p.id = ${alias as never}.project_id
      and ${projectReadable(sql`p`, userId, tokenRepositories) as never}
  )
  and ${direct(alias, userId, tokenRepositories) as never}
)`;

/**
 * A topic membership whose BOTH topic and pull request are visible.
 *
 * A topic membership carries a pull_request_id, and a private pull request (one
 * in a repository the caller cannot see) must not leak through it, so both the
 * topic and the pull request's repository must be visible.
 */
const topicMembershipReadable: ReadPredicate = (
  alias,
  userId,
  tokenRepositories,
) => sql`(
  exists (
    select 1 from topic t
    where t.id = ${alias as never}.topic_id
      and ${topicReadable(sql`t`, userId, tokenRepositories) as never}
  )
  and ${viaPullRequest(alias, userId, tokenRepositories) as never}
)`;

/** A personal access token belonging to the caller */
const ownToken: ReadPredicate = (alias, userId) =>
  sql`${alias as never}.user_id = ${userId as never}`;

/** Rows reaching their scope through a personal access token */
const viaToken: ReadPredicate = (alias, userId) => sql`exists (
  select 1 from personal_access_token pat
  where pat.id = ${alias as never}.personal_access_token_id
    and pat.user_id = ${userId as never}
)`;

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
 * An organization whose row the caller may read: one of their memberships, or
 * a workspace that owns a repository they can see, so a public repository page
 * can still show the workspace that owns it. Only the name, slug, and profile
 * fields are in the API; billing and deletion state are hidden (see
 * `SmartTag.plugin.ts`).
 *
 * Correlated on purpose: `exists` over `repository.organization_id` stops at
 * the workspace's first visible repository. The earlier `id in (memberships
 * union <workspace of every visible repository>)` could not be narrowed per
 * row, so every select of an organization (each repository list selects
 * `organization { slug }`) listed the workspace of every public repository on
 * the platform
 */
const organizationReadable: ReadPredicate = (
  alias,
  userId,
  tokenRepositories,
) => sql`(
  exists (
    select 1 from organization_member om
    where om.organization_id = ${alias as never}.id
      and om.user_id = ${userId as never}
  )
  or exists (
    select 1 from repository r
    where r.organization_id = ${alias as never}.id
      and ${repositoryReadable(sql`r`, userId, tokenRepositories) as never}
  )
)`;

/** A tester application belonging to the caller */
const ownTesterApplication: ReadPredicate = (alias, userId) =>
  sql`${alias as never}.user_id = ${userId as never}`;

/** An agent the caller may see: their own, or their workspaces' */
const agentReadable: ReadPredicate = (alias, userId) => sql`(
  ${alias as never}.owner_id = ${userId as never}
  or ${inCallerOrganization(alias, userId) as never}
)`;

/**
 * A relationship type the caller may see: the global set plus the types their
 * workspaces define
 */
const relationshipTypeReadable: ReadPredicate = (alias, userId) => sql`(
  ${alias as never}.organization_id is null
  or ${inCallerOrganization(alias, userId) as never}
)`;

/** A membership row of a workspace the caller belongs to */
const organizationMemberReadable: ReadPredicate = (alias, userId) =>
  inCallerOrganization(alias, userId);

type SelectAuth = ($step: PgSelectStep<any>) => void;

/**
 * Build a read rule from its predicate.
 *
 * The caller's id and token confinement are bound as placeholders on the
 * select, so the rule follows the select wherever grafast plans it (a root
 * list, a relation off another row, a single-row lookup, `node`)
 */
const readRule = (buildPredicate: ReadPredicate): SelectAuth =>
  EXPORTABLE(
    (context, lambda, TYPES, buildPredicate): SelectAuth =>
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
          buildPredicate($step.alias, userId, tokenRepositories) as never,
        );
      },
    [context, lambda, TYPES, buildPredicate],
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
  repository: readRule(repositoryReadable),
  // rows carrying a direct repository_id
  pull_request: readRule(direct),
  stack: readRule(direct),
  change: readRule(direct),
  branch_protection_rule: readRule(direct),
  external_dependency: readRule(direct),
  merge_batch: readRule(direct),
  merge_queue_entry: readRule(direct),
  repository_collaborator: readRule(direct),
  // rows reaching a repository through their pull request or change
  pull_request_comment: readRule(viaPullRequest),
  pull_request_review: readRule(viaPullRequest),
  verification_check: readRule(viaChange),
  // the polyrepo graph. An edge is only visible when BOTH ends are
  repository_relationship: readRule(relationshipReadable),
  repository_relationship_metadata: readRule(viaRelationship),
  repository_relationship_type: readRule(relationshipTypeReadable),
  // projects and topics have no public arm; a membership needs both its
  // project (or topic) and its repository (or pull request) visible
  project: readRule(projectReadable),
  project_repository: readRule(projectMembershipReadable),
  topic: readRule(topicReadable),
  topic_pull_request: readRule(topicMembershipReadable),
  // not repository-derived, but the same class of cross-account read leak
  agent: readRule(agentReadable),
  organization: readRule(organizationReadable),
  organization_member: readRule(organizationMemberReadable),
  // a token, and the repository whitelist confining it, are only its owner's
  personal_access_token: readRule(ownToken),
  personal_access_token_repository: readRule(viaToken),
  tester_application: readRule(ownTesterApplication),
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
