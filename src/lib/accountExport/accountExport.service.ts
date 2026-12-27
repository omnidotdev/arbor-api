/**
 * Arbor's part of a person's "Download your data" archive, which Gatekeeper
 * assembles in the background and fetches from `GET /account-export/:userId`
 * (routes/accountExport.routes.ts).
 *
 * Every row is mapped onto an explicit whitelist of fields: nothing is spread
 * through, so a column added later never reaches an archive unless it is named
 * here. Never exported: access token hashes or prefixes, git contents, avatar
 * URLs (they can be signed image links), and external check links (they can
 * carry a CI provider's token)
 */

import { and, asc, eq, gt, isNull } from "drizzle-orm";

import {
  agentTable,
  branchProtectionRuleTable,
  changeTable,
  externalDependencyTable,
  mergeBatchTable,
  mergeQueueEntryTable,
  organizationMemberTable,
  organizationTable,
  personalAccessTokenRepositoryTable,
  personalAccessTokenTable,
  projectRepositoryTable,
  projectTable,
  pullRequestCommentTable,
  pullRequestReviewTable,
  pullRequestTable,
  repositoryCollaboratorTable,
  repositoryRedirectTable,
  repositoryRelationshipMetadataTable,
  repositoryRelationshipTable,
  repositoryRelationshipTypeTable,
  repositoryTable,
  stackTable,
  testerApplicationTable,
  topicPullRequestTable,
  topicTable,
  userTable,
  verificationCheckTable,
} from "lib/db/schema";
import { storageKeyWithOwner } from "lib/git/storageKey";
import describeError from "lib/logging/describeError";
import { EXPORT_PAGE_SIZE, isoTimestamp, paged } from "./jsonStream";

import type { SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { dbPool } from "lib/db/db";
import type { StorageKey } from "lib/git/storageKey";

/** The database the export reads (the internal pool: it is not a GraphQL read) */
export type ExportDb = Pick<typeof dbPool, "select">;

/** A repository's branches and tags, as read from git storage */
interface RepositoryRefs {
  branches: Array<{ name: string; sha: string; isDefault: boolean }>;
  tags: Array<{ name: string; sha: string }>;
}

export interface ArborExportOptions {
  db: ExportDb;
  /** Reads a repository's branches and tags from git storage */
  listRefs: (storage: StorageKey) => Promise<RepositoryRefs>;
  /** Public clone base URL, without a trailing slash */
  gitBaseUrl: string;
  /** Rows per database page */
  pageSize?: number;
  /** Logs a failure server-side */
  logError?: (message: string, error: unknown) => void;
}

/** The Arbor rows the export is about, resolved before streaming starts */
export interface ExportSubjects {
  /** The person's Arbor user row, null when they never used Arbor */
  user: {
    id: string;
    name: string;
    username: string;
    email: string;
    bio: string | null;
    createdAt: string;
    updatedAt: string;
  } | null;
  /** The personal workspace asked for, null when none was given */
  workspace: {
    /** Gatekeeper's organization id */
    id: string;
    /** Arbor's organization row, null when Arbor never saw the workspace */
    row: {
      id: string;
      name: string | null;
      slug: string | null;
      description: string | null;
      isPersonal: boolean;
      createdAt: string;
      updatedAt: string;
      deletedAt: Date | null;
      deletionReason: string | null;
    } | null;
  } | null;
}

/** What the export leaves out, and how the holder gets it */
const ARBOR_NOT_INCLUDED: ReadonlyArray<{ what: string; how: string }> = [
  {
    what: "Repository contents (files, commits, history, and tags)",
    how: "Clone each repository with `git clone <cloneUrl>`, signing in with your Arbor username and an access token. Every repository's cloneUrl is listed in this file",
  },
  {
    what: "Access token values",
    how: "Arbor keeps only a one-way hash of each token, so a token cannot be recovered. Each token's name, permission, and dates are listed; create a new token in Arbor's settings if you need one",
  },
  {
    what: "Profile and workspace pictures",
    how: "Download them from your Omni account and workspace settings",
  },
  {
    what: "Links to external check details",
    how: "Open the check on its change in Arbor to follow the link to the system that ran it",
  },
  {
    what: "Repositories and other content of team workspaces",
    how: "A team workspace's content belongs to that workspace; an owner or admin of it can clone its repositories",
  },
  {
    what: "Plan, invoices, and payment details",
    how: "Billing is listed in the billing part of this archive",
  },
];

/* -------------------------------------------------------------------------- */
/* Paging                                                                     */
/* -------------------------------------------------------------------------- */

/** `column > last` for keyset paging, or nothing on the first page */
const after = (column: PgColumn, last: string | undefined): SQL | undefined =>
  last === undefined ? undefined : gt(column, last);

/* -------------------------------------------------------------------------- */
/* Subjects                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Find the person's Arbor user (keyed by their Gatekeeper id) and the personal
 * workspace's Arbor organization row (keyed by Gatekeeper's organization id).
 * Read before the response starts, so a database that cannot be reached fails
 * the request cleanly instead of breaking a stream
 */
export const resolveExportSubjects = async (
  db: ExportDb,
  userId: string,
  personalWorkspaceId: string | undefined,
): Promise<ExportSubjects> => {
  const [user] = await db
    .select({
      id: userTable.id,
      name: userTable.name,
      username: userTable.username,
      email: userTable.email,
      bio: userTable.bio,
      createdAt: userTable.createdAt,
      updatedAt: userTable.updatedAt,
    })
    .from(userTable)
    .where(eq(userTable.identityProviderId, userId))
    .limit(1);

  if (!personalWorkspaceId) return { user: user ?? null, workspace: null };

  const [row] = await db
    .select({
      id: organizationTable.id,
      name: organizationTable.name,
      slug: organizationTable.slug,
      description: organizationTable.description,
      isPersonal: organizationTable.isPersonal,
      createdAt: organizationTable.createdAt,
      updatedAt: organizationTable.updatedAt,
      deletedAt: organizationTable.deletedAt,
      deletionReason: organizationTable.deletionReason,
    })
    .from(organizationTable)
    .where(eq(organizationTable.idpOrganizationId, personalWorkspaceId))
    .limit(1);

  return {
    user: user ?? null,
    workspace: { id: personalWorkspaceId, row: row ?? null },
  };
};

/* -------------------------------------------------------------------------- */
/* Document                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The export document, with every collection a lazy paged read (see
 * lib/accountExport/jsonStream). `user` holds what is tied to the person
 * themself, across every repository; `workspace` holds the personal
 * workspace's content. Repositories the person owns outside any workspace are
 * theirs alone, so they are listed under `user`
 */
export const arborExportDocument = (
  options: ArborExportOptions,
  subjects: ExportSubjects,
  exportedAt: Date,
) => {
  const {
    db,
    listRefs,
    gitBaseUrl,
    pageSize = EXPORT_PAGE_SIZE,
    logError = (message, error) => console.error(message, describeError(error)),
  } = options;

  /** A paged read keyed by the row's `id` */
  const page = <Row extends { id: string }, Out>(
    fetchPage: (cursor: string | undefined, limit: number) => Promise<Row[]>,
    map: (row: Row) => Out,
  ) => paged(fetchPage, (row) => row.id, map, pageSize);

  /** A paged read keyed by another unique column */
  const pageBy = <Row, Out>(
    fetchPage: (cursor: string | undefined, limit: number) => Promise<Row[]>,
    keyOf: (row: Row) => string,
    map: (row: Row) => Out,
  ) => paged(fetchPage, keyOf, map, pageSize);

  /* ---------------------------- repositories ---------------------------- */

  const repositoryColumns = {
    id: repositoryTable.id,
    name: repositoryTable.name,
    slug: repositoryTable.slug,
    description: repositoryTable.description,
    visibility: repositoryTable.visibility,
    defaultBranch: repositoryTable.defaultBranch,
    createdAt: repositoryTable.createdAt,
    updatedAt: repositoryTable.updatedAt,
    storageKey: repositoryTable.storageKey,
    ownerUsername: userTable.username,
  };

  type RepositoryRow = {
    id: string;
    name: string;
    slug: string;
    description: string | null;
    visibility: string;
    defaultBranch: string;
    createdAt: string;
    updatedAt: string;
    storageKey: string | null;
    ownerUsername: string;
  };

  /** Repositories matching a condition, with their owner's username */
  const repositoriesWhere = (where: SQL | undefined) =>
    page(
      (last, limit) =>
        db
          .select(repositoryColumns)
          .from(repositoryTable)
          .innerJoin(userTable, eq(repositoryTable.ownerId, userTable.id))
          .where(and(where, after(repositoryTable.id, last)))
          .orderBy(asc(repositoryTable.id))
          .limit(limit),
      (row: RepositoryRow) => repositoryRecord(row),
    );

  /** Branches and tags; null when the repository's storage cannot be read */
  const repositoryRefs = async (row: RepositoryRow) => {
    try {
      const storage = storageKeyWithOwner(row, row.ownerUsername);
      return storage ? await listRefs(storage) : null;
    } catch (error) {
      logError(
        `[AccountExport] could not list refs of repository ${row.id}:`,
        error,
      );
      return null;
    }
  };

  const pullRequestsOf = (repositoryId: string) =>
    page(
      (last, limit) =>
        db
          .select()
          .from(pullRequestTable)
          .where(
            and(
              eq(pullRequestTable.repositoryId, repositoryId),
              after(pullRequestTable.id, last),
            ),
          )
          .orderBy(asc(pullRequestTable.id))
          .limit(limit),
      (row) => ({
        ...pullRequestRecord(row),
        reviews: reviewsWhere(eq(pullRequestReviewTable.pullRequestId, row.id)),
        comments: commentsWhere(
          eq(pullRequestCommentTable.pullRequestId, row.id),
        ),
      }),
    );

  const stacksWhere = (where: SQL) =>
    page(
      (last, limit) =>
        db
          .select()
          .from(stackTable)
          .where(and(where, after(stackTable.id, last)))
          .orderBy(asc(stackTable.id))
          .limit(limit),
      (row) => ({
        id: row.id,
        repositoryId: row.repositoryId,
        authorId: row.authorId,
        authoredByAgentId: row.authoredByAgentId,
        title: row.title,
        description: row.description,
        baseBranch: row.baseBranch,
        status: row.status,
        createdAt: isoTimestamp(row.createdAt),
        updatedAt: isoTimestamp(row.updatedAt),
        changes: changesOf(row.id),
      }),
    );

  const changesOf = (stackId: string) =>
    page(
      (last, limit) =>
        db
          .select()
          .from(changeTable)
          .where(
            and(eq(changeTable.stackId, stackId), after(changeTable.id, last)),
          )
          .orderBy(asc(changeTable.id))
          .limit(limit),
      (row) => ({
        id: row.id,
        parentChangeId: row.parentChangeId,
        commitSha: row.commitSha,
        headBranch: row.headBranch,
        title: row.title,
        description: row.description,
        position: row.position,
        status: row.status,
        pullRequestId: row.pullRequestId,
        createdAt: isoTimestamp(row.createdAt),
        updatedAt: isoTimestamp(row.updatedAt),
        verificationChecks: page(
          (last, limit) =>
            db
              .select({
                id: verificationCheckTable.id,
                name: verificationCheckTable.name,
                category: verificationCheckTable.category,
                status: verificationCheckTable.status,
                required: verificationCheckTable.required,
                summary: verificationCheckTable.summary,
                createdAt: verificationCheckTable.createdAt,
                updatedAt: verificationCheckTable.updatedAt,
              })
              .from(verificationCheckTable)
              .where(
                and(
                  eq(verificationCheckTable.changeId, row.id),
                  after(verificationCheckTable.id, last),
                ),
              )
              .orderBy(asc(verificationCheckTable.id))
              .limit(limit),
          (check) => ({
            name: check.name,
            category: check.category,
            status: check.status,
            required: check.required,
            summary: check.summary,
            createdAt: isoTimestamp(check.createdAt),
            updatedAt: isoTimestamp(check.updatedAt),
          }),
        ),
      }),
    );

  const repositoryRecord = (row: RepositoryRow) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    visibility: row.visibility,
    defaultBranch: row.defaultBranch,
    ownerUsername: row.ownerUsername,
    cloneUrl: `${gitBaseUrl}/${encodeURIComponent(row.ownerUsername)}/${encodeURIComponent(row.slug)}.git`,
    createdAt: isoTimestamp(row.createdAt),
    updatedAt: isoTimestamp(row.updatedAt),
    refs: () => repositoryRefs(row),
    collaborators: pageBy(
      (last, limit) =>
        db
          .select({
            userId: repositoryCollaboratorTable.userId,
            username: userTable.username,
            permission: repositoryCollaboratorTable.permission,
            createdAt: repositoryCollaboratorTable.createdAt,
            updatedAt: repositoryCollaboratorTable.updatedAt,
          })
          .from(repositoryCollaboratorTable)
          .innerJoin(
            userTable,
            eq(repositoryCollaboratorTable.userId, userTable.id),
          )
          .where(
            and(
              eq(repositoryCollaboratorTable.repositoryId, row.id),
              after(repositoryCollaboratorTable.userId, last),
            ),
          )
          .orderBy(asc(repositoryCollaboratorTable.userId))
          .limit(limit),
      (collaborator) => collaborator.userId,
      (collaborator) => ({
        userId: collaborator.userId,
        username: collaborator.username,
        permission: collaborator.permission,
        createdAt: isoTimestamp(collaborator.createdAt),
        updatedAt: isoTimestamp(collaborator.updatedAt),
      }),
    ),
    branchProtectionRules: page(
      (last, limit) =>
        db
          .select()
          .from(branchProtectionRuleTable)
          .where(
            and(
              eq(branchProtectionRuleTable.repositoryId, row.id),
              after(branchProtectionRuleTable.id, last),
            ),
          )
          .orderBy(asc(branchProtectionRuleTable.id))
          .limit(limit),
      (rule) => ({
        refPattern: rule.refPattern,
        requiredApprovals: rule.requiredApprovals,
        requirePassingChecks: rule.requirePassingChecks,
        createdAt: isoTimestamp(rule.createdAt),
        updatedAt: isoTimestamp(rule.updatedAt),
      }),
    ),
    previousPaths: page(
      (last, limit) =>
        db
          .select()
          .from(repositoryRedirectTable)
          .where(
            and(
              eq(repositoryRedirectTable.repositoryId, row.id),
              after(repositoryRedirectTable.id, last),
            ),
          )
          .orderBy(asc(repositoryRedirectTable.id))
          .limit(limit),
      (redirect) => ({
        ownerUsername: redirect.ownerUsername,
        slug: redirect.slug,
        movedAt: isoTimestamp(redirect.createdAt),
      }),
    ),
    relationships: page(
      (last, limit) =>
        db
          .select({
            id: repositoryRelationshipTable.id,
            targetRepositoryId: repositoryRelationshipTable.targetRepositoryId,
            type: repositoryRelationshipTypeTable.name,
            detectionSource: repositoryRelationshipTable.detectionSource,
            confidence: repositoryRelationshipTable.confidence,
            versionConstraint: repositoryRelationshipTable.versionConstraint,
            branch: repositoryRelationshipTable.branch,
            createdAt: repositoryRelationshipTable.createdAt,
            updatedAt: repositoryRelationshipTable.updatedAt,
          })
          .from(repositoryRelationshipTable)
          .innerJoin(
            repositoryRelationshipTypeTable,
            eq(
              repositoryRelationshipTable.relationshipTypeId,
              repositoryRelationshipTypeTable.id,
            ),
          )
          .where(
            and(
              eq(repositoryRelationshipTable.sourceRepositoryId, row.id),
              after(repositoryRelationshipTable.id, last),
            ),
          )
          .orderBy(asc(repositoryRelationshipTable.id))
          .limit(limit),
      (relationship) => ({
        targetRepositoryId: relationship.targetRepositoryId,
        type: relationship.type,
        detectionSource: relationship.detectionSource,
        confidence: relationship.confidence,
        versionConstraint: relationship.versionConstraint,
        branch: relationship.branch,
        createdAt: isoTimestamp(relationship.createdAt),
        updatedAt: isoTimestamp(relationship.updatedAt),
        metadata: page(
          (last, limit) =>
            db
              .select()
              .from(repositoryRelationshipMetadataTable)
              .where(
                and(
                  eq(
                    repositoryRelationshipMetadataTable.relationshipId,
                    relationship.id,
                  ),
                  after(repositoryRelationshipMetadataTable.id, last),
                ),
              )
              .orderBy(asc(repositoryRelationshipMetadataTable.id))
              .limit(limit),
          (entry) => ({ key: entry.key, value: entry.value }),
        ),
      }),
    ),
    externalDependencies: page(
      (last, limit) =>
        db
          .select()
          .from(externalDependencyTable)
          .where(
            and(
              eq(externalDependencyTable.repositoryId, row.id),
              after(externalDependencyTable.id, last),
            ),
          )
          .orderBy(asc(externalDependencyTable.id))
          .limit(limit),
      (dependency) => ({
        packageManager: dependency.packageManager,
        packageName: dependency.packageName,
        versionConstraint: dependency.versionConstraint,
        detectionSource: dependency.detectionSource,
        createdAt: isoTimestamp(dependency.createdAt),
      }),
    ),
    pullRequests: pullRequestsOf(row.id),
    stacks: stacksWhere(eq(stackTable.repositoryId, row.id)),
    mergeQueueEntries: page(
      (last, limit) =>
        db
          .select()
          .from(mergeQueueEntryTable)
          .where(
            and(
              eq(mergeQueueEntryTable.repositoryId, row.id),
              after(mergeQueueEntryTable.id, last),
            ),
          )
          .orderBy(asc(mergeQueueEntryTable.id))
          .limit(limit),
      (entry) => ({
        id: entry.id,
        stackId: entry.stackId,
        pullRequestId: entry.pullRequestId,
        batchId: entry.batchId,
        state: entry.state,
        position: entry.position,
        targetBranch: entry.targetBranch,
        enqueuedAt: isoTimestamp(entry.enqueuedAt),
        createdAt: isoTimestamp(entry.createdAt),
        updatedAt: isoTimestamp(entry.updatedAt),
      }),
    ),
    mergeBatches: page(
      (last, limit) =>
        db
          .select()
          .from(mergeBatchTable)
          .where(
            and(
              eq(mergeBatchTable.repositoryId, row.id),
              after(mergeBatchTable.id, last),
            ),
          )
          .orderBy(asc(mergeBatchTable.id))
          .limit(limit),
      (batch) => ({
        id: batch.id,
        speculativeBranch: batch.speculativeBranch,
        ciStatus: batch.ciStatus,
        createdAt: isoTimestamp(batch.createdAt),
        updatedAt: isoTimestamp(batch.updatedAt),
      }),
    ),
  });

  /* -------------------------- pull request parts ------------------------- */

  const pullRequestRecord = (row: typeof pullRequestTable.$inferSelect) => ({
    id: row.id,
    repositoryId: row.repositoryId,
    number: row.number,
    authorId: row.authorId,
    authoredByAgentId: row.authoredByAgentId,
    title: row.title,
    description: row.description,
    state: row.state,
    sourceBranch: row.sourceBranch,
    targetBranch: row.targetBranch,
    mergeCommitSha: row.mergeCommitSha,
    mergedAt: isoTimestamp(row.mergedAt),
    mergedById: row.mergedById,
    closedAt: isoTimestamp(row.closedAt),
    createdAt: isoTimestamp(row.createdAt),
    updatedAt: isoTimestamp(row.updatedAt),
  });

  const reviewsWhere = (where: SQL) =>
    page(
      (last, limit) =>
        db
          .select()
          .from(pullRequestReviewTable)
          .where(and(where, after(pullRequestReviewTable.id, last)))
          .orderBy(asc(pullRequestReviewTable.id))
          .limit(limit),
      (row) => ({
        id: row.id,
        pullRequestId: row.pullRequestId,
        reviewerId: row.reviewerId,
        state: row.state,
        body: row.body,
        submittedAt: isoTimestamp(row.submittedAt),
        createdAt: isoTimestamp(row.createdAt),
        updatedAt: isoTimestamp(row.updatedAt),
      }),
    );

  const commentsWhere = (where: SQL) =>
    page(
      (last, limit) =>
        db
          .select()
          .from(pullRequestCommentTable)
          .where(and(where, after(pullRequestCommentTable.id, last)))
          .orderBy(asc(pullRequestCommentTable.id))
          .limit(limit),
      (row) => ({
        id: row.id,
        pullRequestId: row.pullRequestId,
        authorId: row.authorId,
        body: row.body,
        path: row.path,
        line: row.line,
        side: row.side,
        commitSha: row.commitSha,
        replyToId: row.replyToId,
        createdAt: isoTimestamp(row.createdAt),
        updatedAt: isoTimestamp(row.updatedAt),
      }),
    );

  /* ---------------------- projects, topics, agents ----------------------- */

  const projectsWhere = (where: SQL) =>
    page(
      (last, limit) =>
        db
          .select()
          .from(projectTable)
          .where(and(where, after(projectTable.id, last)))
          .orderBy(asc(projectTable.id))
          .limit(limit),
      (row) => ({
        id: row.id,
        name: row.name,
        slug: row.slug,
        description: row.description,
        visibility: row.visibility,
        createdAt: isoTimestamp(row.createdAt),
        updatedAt: isoTimestamp(row.updatedAt),
        repositories: page(
          (last, limit) =>
            db
              .select()
              .from(projectRepositoryTable)
              .where(
                and(
                  eq(projectRepositoryTable.projectId, row.id),
                  after(projectRepositoryTable.id, last),
                ),
              )
              .orderBy(asc(projectRepositoryTable.id))
              .limit(limit),
          (member) => ({
            repositoryId: member.repositoryId,
            detectionSource: member.detectionSource,
            addedAt: isoTimestamp(member.createdAt),
          }),
        ),
      }),
    );

  const topicsWhere = (where: SQL) =>
    page(
      (last, limit) =>
        db
          .select()
          .from(topicTable)
          .where(and(where, after(topicTable.id, last)))
          .orderBy(asc(topicTable.id))
          .limit(limit),
      (row) => ({
        id: row.id,
        title: row.title,
        description: row.description,
        status: row.status,
        createdAt: isoTimestamp(row.createdAt),
        updatedAt: isoTimestamp(row.updatedAt),
        pullRequests: page(
          (last, limit) =>
            db
              .select()
              .from(topicPullRequestTable)
              .where(
                and(
                  eq(topicPullRequestTable.topicId, row.id),
                  after(topicPullRequestTable.id, last),
                ),
              )
              .orderBy(asc(topicPullRequestTable.id))
              .limit(limit),
          (member) => ({
            pullRequestId: member.pullRequestId,
            addedAt: isoTimestamp(member.createdAt),
          }),
        ),
      }),
    );

  const agentsWhere = (where: SQL) =>
    page(
      (last, limit) =>
        db
          .select()
          .from(agentTable)
          .where(and(where, after(agentTable.id, last)))
          .orderBy(asc(agentTable.id))
          .limit(limit),
      (row) => ({
        id: row.id,
        name: row.name,
        slug: row.slug,
        description: row.description,
        model: row.model,
        vendor: row.vendor,
        createdAt: isoTimestamp(row.createdAt),
        updatedAt: isoTimestamp(row.updatedAt),
      }),
    );

  /* --------------------------------- user -------------------------------- */

  const user = subjects.user;

  const userSection = () => {
    if (!user) {
      return {
        profile: null,
        workspaceMemberships: [],
        accessTokens: [],
        repositories: [],
        projects: [],
        topics: [],
        agents: [],
        repositoryCollaborations: [],
        pullRequests: [],
        pullRequestReviews: [],
        pullRequestComments: [],
        stacks: [],
        betaApplication: null,
      };
    }

    // Owned by the person with no workspace: theirs alone
    const ownedOutsideWorkspaces = (
      ownerId: PgColumn,
      organizationId: PgColumn,
    ) => and(eq(ownerId, user.id), isNull(organizationId)) as SQL;

    return {
      profile: {
        id: user.id,
        username: user.username,
        name: user.name,
        email: user.email,
        bio: user.bio,
        createdAt: isoTimestamp(user.createdAt),
        updatedAt: isoTimestamp(user.updatedAt),
      },
      workspaceMemberships: page(
        (last, limit) =>
          db
            .select({
              id: organizationMemberTable.id,
              workspaceId: organizationTable.idpOrganizationId,
              name: organizationTable.name,
              slug: organizationTable.slug,
              isPersonal: organizationTable.isPersonal,
              roles: organizationMemberTable.roles,
              syncedAt: organizationMemberTable.syncedAt,
            })
            .from(organizationMemberTable)
            .innerJoin(
              organizationTable,
              eq(organizationMemberTable.organizationId, organizationTable.id),
            )
            .where(
              and(
                eq(organizationMemberTable.userId, user.id),
                after(organizationMemberTable.id, last),
              ),
            )
            .orderBy(asc(organizationMemberTable.id))
            .limit(limit),
        (row) => ({
          workspaceId: row.workspaceId,
          name: row.name,
          slug: row.slug,
          isPersonal: row.isPersonal,
          roles: row.roles,
          lastConfirmedAt: isoTimestamp(row.syncedAt),
        }),
      ),
      // Never the token hash or its display prefix
      accessTokens: page(
        (last, limit) =>
          db
            .select({
              id: personalAccessTokenTable.id,
              name: personalAccessTokenTable.name,
              agentId: personalAccessTokenTable.agentId,
              permission: personalAccessTokenTable.permission,
              lastUsedAt: personalAccessTokenTable.lastUsedAt,
              expiresAt: personalAccessTokenTable.expiresAt,
              createdAt: personalAccessTokenTable.createdAt,
            })
            .from(personalAccessTokenTable)
            .where(
              and(
                eq(personalAccessTokenTable.userId, user.id),
                after(personalAccessTokenTable.id, last),
              ),
            )
            .orderBy(asc(personalAccessTokenTable.id))
            .limit(limit),
        (row) => ({
          id: row.id,
          name: row.name,
          agentId: row.agentId,
          permission: row.permission,
          createdAt: isoTimestamp(row.createdAt),
          lastUsedAt: isoTimestamp(row.lastUsedAt),
          expiresAt: isoTimestamp(row.expiresAt),
          repositoryScopes: page(
            (last, limit) =>
              db
                .select({
                  id: personalAccessTokenRepositoryTable.id,
                  repositoryId: personalAccessTokenRepositoryTable.repositoryId,
                  refPatterns: personalAccessTokenRepositoryTable.refPatterns,
                  pathPatterns: personalAccessTokenRepositoryTable.pathPatterns,
                })
                .from(personalAccessTokenRepositoryTable)
                .where(
                  and(
                    eq(
                      personalAccessTokenRepositoryTable.personalAccessTokenId,
                      row.id,
                    ),
                    after(personalAccessTokenRepositoryTable.id, last),
                  ),
                )
                .orderBy(asc(personalAccessTokenRepositoryTable.id))
                .limit(limit),
            (scope) => ({
              repositoryId: scope.repositoryId,
              refPatterns: scope.refPatterns,
              pathPatterns: scope.pathPatterns,
            }),
          ),
        }),
      ),
      repositories: repositoriesWhere(
        ownedOutsideWorkspaces(
          repositoryTable.ownerId,
          repositoryTable.organizationId,
        ),
      ),
      projects: projectsWhere(
        ownedOutsideWorkspaces(
          projectTable.ownerId,
          projectTable.organizationId,
        ),
      ),
      topics: topicsWhere(
        ownedOutsideWorkspaces(topicTable.ownerId, topicTable.organizationId),
      ),
      agents: agentsWhere(
        ownedOutsideWorkspaces(agentTable.ownerId, agentTable.organizationId),
      ),
      repositoryCollaborations: pageBy(
        (last, limit) =>
          db
            .select({
              repositoryId: repositoryCollaboratorTable.repositoryId,
              repositoryName: repositoryTable.name,
              repositorySlug: repositoryTable.slug,
              permission: repositoryCollaboratorTable.permission,
              createdAt: repositoryCollaboratorTable.createdAt,
              updatedAt: repositoryCollaboratorTable.updatedAt,
            })
            .from(repositoryCollaboratorTable)
            .innerJoin(
              repositoryTable,
              eq(repositoryCollaboratorTable.repositoryId, repositoryTable.id),
            )
            .where(
              and(
                eq(repositoryCollaboratorTable.userId, user.id),
                after(repositoryCollaboratorTable.repositoryId, last),
              ),
            )
            .orderBy(asc(repositoryCollaboratorTable.repositoryId))
            .limit(limit),
        (row) => row.repositoryId,
        (row) => ({
          repositoryId: row.repositoryId,
          repositoryName: row.repositoryName,
          repositorySlug: row.repositorySlug,
          permission: row.permission,
          createdAt: isoTimestamp(row.createdAt),
          updatedAt: isoTimestamp(row.updatedAt),
        }),
      ),
      pullRequests: page(
        (last, limit) =>
          db
            .select()
            .from(pullRequestTable)
            .where(
              and(
                eq(pullRequestTable.authorId, user.id),
                after(pullRequestTable.id, last),
              ),
            )
            .orderBy(asc(pullRequestTable.id))
            .limit(limit),
        pullRequestRecord,
      ),
      pullRequestReviews: reviewsWhere(
        eq(pullRequestReviewTable.reviewerId, user.id),
      ),
      pullRequestComments: commentsWhere(
        eq(pullRequestCommentTable.authorId, user.id),
      ),
      stacks: stacksWhere(eq(stackTable.authorId, user.id)),
      betaApplication: async () => {
        const [row] = await db
          .select()
          .from(testerApplicationTable)
          .where(eq(testerApplicationTable.userId, user.id))
          .limit(1);
        if (!row) return null;
        return {
          answers: row.answers,
          status: row.status,
          reviewerNote: row.reviewerNote,
          ndaAccepted: row.ndaAccepted,
          ndaVersion: row.ndaVersion,
          ndaAcceptedAt: isoTimestamp(row.ndaAcceptedAt),
          createdAt: isoTimestamp(row.createdAt),
          updatedAt: isoTimestamp(row.updatedAt),
        };
      },
    };
  };

  /* ------------------------------ workspace ------------------------------ */

  const workspaceSection = () => {
    const workspace = subjects.workspace;
    if (!workspace) return null;

    const row = workspace.row;
    if (!row) {
      return {
        workspaceId: workspace.id,
        settings: null,
        repositories: [],
        projects: [],
        topics: [],
        agents: [],
        relationshipTypes: [],
      };
    }

    return {
      workspaceId: workspace.id,
      settings: {
        name: row.name,
        slug: row.slug,
        description: row.description,
        isPersonal: row.isPersonal,
        createdAt: isoTimestamp(row.createdAt),
        updatedAt: isoTimestamp(row.updatedAt),
        deletedAt: isoTimestamp(row.deletedAt),
        deletionReason: row.deletionReason,
      },
      repositories: repositoriesWhere(
        eq(repositoryTable.organizationId, row.id),
      ),
      projects: projectsWhere(eq(projectTable.organizationId, row.id)),
      topics: topicsWhere(eq(topicTable.organizationId, row.id)),
      agents: agentsWhere(eq(agentTable.organizationId, row.id)),
      relationshipTypes: page(
        (last, limit) =>
          db
            .select()
            .from(repositoryRelationshipTypeTable)
            .where(
              and(
                eq(repositoryRelationshipTypeTable.organizationId, row.id),
                after(repositoryRelationshipTypeTable.id, last),
              ),
            )
            .orderBy(asc(repositoryRelationshipTypeTable.id))
            .limit(limit),
        (type) => ({
          name: type.name,
          description: type.description,
          isDirected: type.isDirected,
          createdAt: isoTimestamp(type.createdAt),
        }),
      ),
    };
  };

  return {
    product: "Arbor",
    exportedAt: exportedAt.toISOString(),
    user: userSection,
    workspace: workspaceSection,
    notIncluded: ARBOR_NOT_INCLUDED,
  };
};
