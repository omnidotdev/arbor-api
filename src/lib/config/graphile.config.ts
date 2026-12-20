import { PgAggregatesPreset } from "@graphile/pg-aggregates";
import { PgSimplifyInflectionPreset } from "@graphile/simplify-inflection";
import { makePgService } from "postgraphile/adaptors/pg";
import { PostGraphileAmberPreset } from "postgraphile/presets/amber";
import { PostGraphileConnectionFilterPreset } from "postgraphile-plugin-connection-filter";

import { pgSubscriber } from "lib/db/pubsub";
import {
  AgentPlugin,
  BranchProtectionRulePlugin,
  ImmutableReferencesPlugin,
  NoNodeIdMutationsPlugin,
  NoRelationOrderingPlugin,
  OrganizationPlugin,
  PrimaryKeyMutationsOnlyPlugin,
  ProjectPlugin,
  PullRequestCommentPlugin,
  PullRequestPlugin,
  PullRequestReviewPlugin,
  RelationFiltersPlugin,
  RepositoryCollaboratorPlugin,
  RepositoryPlugin,
  RepositoryReadPlugin,
  RepositoryRelationshipPlugin,
  ReviewedCommitPlugin,
  ServerOnlyMutationsPlugin,
  SmartTagPlugin,
  StackPlugin,
  TopicPlugin,
  UserPlugin,
} from "lib/graphql/plugins/authorization";
import {
  DependencyDiscoveryPlugin,
  PolyrepoGraphAccessPlugin,
  ProjectMembershipPlugin,
  ProjectVersionDriftPlugin,
  RepositoryBlastRadiusPlugin,
} from "lib/graphql/plugins/dependencies";
import {
  GitDiffPlugin,
  GitMutationsPlugin,
  GitTypesPlugin,
  MovedRepositoryPlugin,
  RepositoryCreatePlugin,
  RepositoryDefaultBranchPlugin,
  RepositoryDeletePlugin,
  RepositoryRenamePlugin,
  RepositoryTransferPlugin,
  RepositoryVisibilityPlugin,
  WorkspaceRepositoryCreatePlugin,
  WorkspaceRepositoryTransferPlugin,
  WorkspaceRepositoryVisibilityPlugin,
} from "lib/graphql/plugins/git";
import { MergeQueueMutationsPlugin } from "lib/graphql/plugins/mergeQueue";
import ObserverPlugin from "lib/graphql/plugins/observer.plugin";
import {
  PersonalAccessTokenCreatePlugin,
  PersonalAccessTokenPlugin,
} from "lib/graphql/plugins/personalAccessToken";
import {
  ProductGrantPlugin,
  ProductWriteGuardPlugin,
} from "lib/graphql/plugins/productGrant";
import {
  OpenPullRequestPlugin,
  SetPullRequestStatePlugin,
} from "lib/graphql/plugins/pullRequest";
import {
  PullRequestSearchPlugin,
  RepositorySearchPlugin,
} from "lib/graphql/plugins/search";
import {
  StackMutationsPlugin,
  VerificationCheckEventsPlugin,
} from "lib/graphql/plugins/stack";
import { PullRequestCommentSubscriptionPlugin } from "lib/graphql/plugins/subscriptions";
import {
  MyTesterApplicationPlugin,
  SubmitTesterApplicationPlugin,
} from "lib/graphql/plugins/testerApplication";
import { TopicReadinessPlugin } from "lib/graphql/plugins/topic";
import { DATABASE_URL, isDevEnv, isProdEnv } from "./env.config";

/**
 * Graphile preset.
 */
const graphilePreset: GraphileConfig.Preset = {
  extends: [
    PostGraphileAmberPreset,
    PgSimplifyInflectionPreset,
    PostGraphileConnectionFilterPreset,
    PgAggregatesPreset,
  ],
  plugins: [
    // Observer plugin (exposes current authenticated user)
    ObserverPlugin,
    // Authorization plugins (pre-mutation validation)
    NoNodeIdMutationsPlugin,
    OrganizationPlugin,
    PrimaryKeyMutationsOnlyPlugin,
    ProjectPlugin,
    TopicPlugin,
    PullRequestPlugin,
    PullRequestCommentPlugin,
    PullRequestReviewPlugin,
    ReviewedCommitPlugin,
    RepositoryPlugin,
    // Read authorization: scope repository connections to what the caller may see
    RepositoryReadPlugin,
    // Relation filters and aggregate ordering run subqueries the read scope
    // never sees; only whitelisted relations stay filterable
    RelationFiltersPlugin,
    NoRelationOrderingPlugin,
    RepositoryCollaboratorPlugin,
    RepositoryRelationshipPlugin,
    // Branch protection rules (admin-gated merge policy)
    BranchProtectionRulePlugin,
    // Agents, and stacks with their changes and verification checks
    AgentPlugin,
    StackPlugin,
    // Refuse writes to server-written tables (also hidden by smart tags)
    ServerOnlyMutationsPlugin,
    // Key columns (primary and foreign keys) are not patchable
    ImmutableReferencesPlugin,
    SmartTagPlugin,
    UserPlugin,
    // Personal access tokens (git HTTPS credentials)
    PersonalAccessTokenPlugin,
    PersonalAccessTokenCreatePlugin,
    // Git GraphQL types and mutations
    GitTypesPlugin,
    GitMutationsPlugin,
    // Git diff exposure (PullRequest / Commit changedFiles + fileDiff)
    GitDiffPlugin,
    RepositoryCreatePlugin,
    WorkspaceRepositoryCreatePlugin,
    // Workspace repository transfer (moves storage, keeps the old path)
    WorkspaceRepositoryTransferPlugin,
    // Workspace repository visibility, for a member who administers it
    WorkspaceRepositoryVisibilityPlugin,
    // First-party products granted an existing repository by its administrator
    ProductGrantPlugin,
    // a granted product never reports checks or reviews over GraphQL
    ProductWriteGuardPlugin,
    // Where a moved repository lives now (old web links redirect)
    MovedRepositoryPlugin,
    // Member-facing repository transfer between workspaces
    RepositoryTransferPlugin,
    // Member-facing visibility change (the only write, so a failed update
    // can never leave a repository half-changed)
    RepositoryVisibilityPlugin,
    // Git storage cleanup on delete (removes the on-disk bare repository)
    RepositoryDeletePlugin,
    // Repository rename (moves the on-disk bare repository with the slug)
    RepositoryRenamePlugin,
    // Sync the on-disk HEAD when a repository's default branch changes
    RepositoryDefaultBranchPlugin,
    // Submit a closed-beta tester application (emits arbor.application.submitted)
    SubmitTesterApplicationPlugin,
    // Read the caller's own closed-beta tester application status (carve-out)
    MyTesterApplicationPlugin,
    // Open a pull request (server-assigned number, author from context)
    OpenPullRequestPlugin,
    // Close / reopen a pull request (authorized, merge-safe transition)
    SetPullRequestStatePlugin,
    // Stacked-change mergeability + merge (records intent, defers base advance)
    StackMutationsPlugin,
    // arbor.verification_check.reported after a GraphQL check write
    VerificationCheckEventsPlugin,
    // Merge queue: enqueue stacks and run a serial processing pass
    MergeQueueMutationsPlugin,
    // Dependency discovery: reconcile the graph from a repository's manifest
    DependencyDiscoveryPlugin,
    // Blast radius: the repositories affected by a change, via reverse deps
    RepositoryBlastRadiusPlugin,
    // Tier gate for the org-wide polyrepo graph (Pro capability)
    PolyrepoGraphAccessPlugin,
    // Project membership reconciled from a repository's arbor.project.json
    ProjectMembershipPlugin,
    // Version drift: packages a project's repos depend on at inconsistent versions
    ProjectVersionDriftPlugin,
    // Cross-repo topic readiness (all-or-nothing submit gate)
    TopicReadinessPlugin,
    // Search indexing plugins
    RepositorySearchPlugin,
    PullRequestSearchPlugin,
    // Realtime: push pull request comment changes via Postgres LISTEN/NOTIFY
    PullRequestCommentSubscriptionPlugin,
  ],
  disablePlugins: ["PgIndexBehaviorsPlugin"],
  schema: {
    retryOnInitFail: isProdEnv,
    sortExport: true,
    pgForbidSetofFunctionsToReturnNull: true,
    jsonScalarAsString: false,
    // See https://github.com/graphile-contrib/postgraphile-plugin-connection-filter?tab=readme-ov-file#handling-null-and-empty-objects
    connectionFilterAllowNullInput: true,
    connectionFilterAllowEmptyObjectInput: true,
  },
  pgServices: [
    makePgService({
      // Introspection, not execution. Query execution goes through the
      // `withPgClient` this app supplies on the context, which uses the separate
      // GraphQL pool (see createGraphqlContext). Deliberately the privileged
      // DATABASE_URL: Postgraphile omits tables the connecting role cannot
      // select, so introspecting as a constrained role would silently shrink the
      // emitted schema rather than filter rows, which is not what RLS is for
      connectionString: DATABASE_URL,
      // LISTEN/NOTIFY subscriber for GraphQL subscriptions. This app supplies
      // its own context function, so the subscriber is also injected onto the
      // context in createGraphqlContext (that is what the `listen` step reads)
      pgSubscriber,
    }),
  ],
  grafast: { explain: isDevEnv },
};

export default graphilePreset;
