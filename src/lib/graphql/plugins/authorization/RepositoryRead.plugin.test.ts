import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { PgAggregatesPreset } from "@graphile/pg-aggregates";
import { PgSimplifyInflectionPreset } from "@graphile/simplify-inflection";
import { getTableName, isTable } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { makeSchema } from "postgraphile";
import { createWithPgClient, makePgService } from "postgraphile/adaptors/pg";
import { grafast } from "postgraphile/grafast";
import { PostGraphileAmberPreset } from "postgraphile/presets/amber";
import { PostGraphileConnectionFilterPreset } from "postgraphile-plugin-connection-filter";

import * as dbSchema from "lib/db/schema";
import {
  NoRelationOrderingPlugin,
  RelationFiltersPlugin,
} from "./RelationFilters.plugin";
import RepositoryReadPlugin, { READ_RULES } from "./RepositoryRead.plugin";
import SmartTagPlugin from "./SmartTag.plugin";

import type { Table } from "drizzle-orm";
import type { GraphQLSchema } from "graphql";

/**
 * Read scope against a real, migrated Postgres, on every path to a row.
 *
 * The root connections were scoped, but the same rows were reachable from
 * anything the caller could already read: `Repository.owner` and
 * `Repository.organization` hang a user's and a workspace's nested lists
 * (authored pull requests, stacks, agents, projects, topics, tester
 * applications, memberships) off a public repository, and the single-row roots
 * (`pullRequest(rowId)`, `stack`, `change`, the `*ById` lookups, `node`) took
 * any id. Each case below reads private rows as an outsider and must come back
 * empty, while the owner and the public rows still read normally. Set
 * READ_SCOPE_TEST_DATABASE_URL to a throwaway database to run it (rows are
 * added, never truncated); skipped otherwise
 */
const TEST_DATABASE_URL = process.env.READ_SCOPE_TEST_DATABASE_URL;

type Result = {
  data?: Record<string, unknown> | null;
  errors?: ReadonlyArray<{ message: string }>;
};

/**
 * Tables with no read rule, each for a stated reason. Anything else in the
 * schema needs one, so a new table is scoped (or argued for here) before it
 * ships
 */
const UNSCOPED_TABLES: Record<string, string> = {
  // a name and an avatar; its root accessors are removed and every private
  // row hanging off it carries its own rule
  user: "reachable only through relations, profile fields only",
  // `-*` in SmartTag.plugin.ts: not in the API at all
  product_repository_grant: "hidden",
  repository_redirect: "hidden",
  deleted_identity: "hidden",
  purged_organization: "hidden",
  repository_storage_task: "hidden",
};

describe("read rule coverage", () => {
  test("every table has a read rule or a stated reason not to", () => {
    const tables = (Object.values(dbSchema) as unknown[])
      .filter((value: unknown): value is Table => isTable(value))
      .map((table) => getTableName(table))
      .sort();
    // guards against a vacuous pass if the schema stops exporting tables
    expect(tables).toContain("pull_request");
    expect(tables.length).toBeGreaterThan(20);
    const uncovered = tables.filter(
      (name) => !(name in READ_RULES) && !(name in UNSCOPED_TABLES),
    );
    expect(uncovered).toEqual([]);
    // and no rule names a table that does not exist
    expect(
      Object.keys(READ_RULES).filter((name) => !tables.includes(name)),
    ).toEqual([]);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("repository read scope", () => {
  let pool: Pool;
  let schema: GraphQLSchema;
  let withPgClient: ReturnType<typeof createWithPgClient>;

  const suffix = crypto.randomUUID().slice(0, 8);
  const SECRET = `secret-${suffix}`;
  const ids: Record<string, string> = {};

  const nodeId = (type: string, rowId: string) =>
    Buffer.from(JSON.stringify([type, rowId])).toString("base64");

  /**
   * Run as `as`. `tokenRepositories` names the fixture repositories a confined
   * token may reach (the `tokenRepositoryIds` array literal); omitted for an
   * unconfined credential
   */
  const run = (
    as: string | null,
    source: string,
    variableValues: Record<string, unknown> = {},
    tokenRepositories?: string[],
  ) =>
    grafast({
      schema,
      source,
      variableValues,
      contextValue: {
        withPgClient,
        pgSettings: null,
        observer: as ? { id: ids[as] } : null,
        tokenRepositoryIds: tokenRepositories
          ? `{${tokenRepositories.map((name) => ids[name]).join(",")}}`
          : null,
      },
    }) as Promise<Result>;

  /** Run as `as`, require no errors, and return the data as text */
  const read = async (
    as: string | null,
    source: string,
    variableValues: Record<string, unknown> = {},
    tokenRepositories?: string[],
  ) => {
    const result = await run(as, source, variableValues, tokenRepositories);
    expect(result.errors).toBeUndefined();
    return { data: result.data ?? {}, text: JSON.stringify(result.data) };
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 4 });
    const db = drizzle({
      client: pool,
      schema: dbSchema,
      casing: "snake_case",
    });
    await migrate(db, {
      migrationsFolder: join(import.meta.dir, "../../../../generated/drizzle"),
    });

    const [alice, mallory] = await db
      .insert(dbSchema.userTable)
      .values(
        ["alice", "mallory"].map((name) => ({
          identityProviderId: crypto.randomUUID(),
          name,
          username: `${name}-${suffix}`,
          email: `${name}-${suffix}@example.test`,
        })),
      )
      .returning();
    ids.alice = alice!.id;
    ids.mallory = mallory!.id;

    const [workspace] = await db
      .insert(dbSchema.organizationTable)
      .values({
        idpOrganizationId: `ws-${suffix}`,
        slug: `ws-${suffix}`,
        name: `ws-${suffix}`,
        billingAccountId: `${SECRET}-billing`,
        deletionReason: `${SECRET}-reason`,
      })
      .returning();
    ids.workspace = workspace!.id;
    // a workspace with no repository an outsider can see
    const [hiddenWorkspace] = await db
      .insert(dbSchema.organizationTable)
      .values({
        idpOrganizationId: `hws-${suffix}`,
        slug: `${SECRET}-ws`,
        name: `${SECRET}-ws`,
      })
      .returning();
    ids.hiddenWorkspace = hiddenWorkspace!.id;
    await db
      .insert(dbSchema.organizationMemberTable)
      .values({ organizationId: hiddenWorkspace!.id, userId: alice!.id });
    const [membership] = await db
      .insert(dbSchema.organizationMemberTable)
      .values({ organizationId: workspace!.id, userId: alice!.id })
      .returning();
    ids.membership = membership!.id;

    const [open, hidden, workspaceOpen] = await db
      .insert(dbSchema.repositoryTable)
      .values([
        {
          name: "open",
          slug: `open-${suffix}`,
          visibility: "public",
          ownerId: alice!.id,
        },
        {
          name: SECRET,
          slug: `hidden-${suffix}`,
          visibility: "private",
          ownerId: alice!.id,
        },
        {
          name: "workspace-open",
          slug: `ws-open-${suffix}`,
          visibility: "public",
          ownerId: alice!.id,
          organizationId: workspace!.id,
        },
      ])
      .returning();
    ids.open = open!.id;
    ids.hidden = hidden!.id;
    ids.workspaceOpen = workspaceOpen!.id;

    const [openPr, hiddenPr] = await db
      .insert(dbSchema.pullRequestTable)
      .values([
        {
          number: 1,
          repositoryId: open!.id,
          authorId: alice!.id,
          title: `open-pr-${suffix}`,
          sourceBranch: "feature",
          targetBranch: "master",
        },
        {
          number: 1,
          repositoryId: hidden!.id,
          authorId: alice!.id,
          mergedById: alice!.id,
          title: `${SECRET}-pr`,
          sourceBranch: "feature",
          targetBranch: "master",
        },
      ])
      .returning();
    ids.openPr = openPr!.id;
    ids.hiddenPr = hiddenPr!.id;

    const [comment] = await db
      .insert(dbSchema.pullRequestCommentTable)
      .values({
        pullRequestId: hiddenPr!.id,
        authorId: alice!.id,
        body: `${SECRET}-comment`,
      })
      .returning();
    ids.comment = comment!.id;
    const [review] = await db
      .insert(dbSchema.pullRequestReviewTable)
      .values({
        pullRequestId: hiddenPr!.id,
        reviewerId: alice!.id,
        body: `${SECRET}-review`,
      })
      .returning();
    ids.review = review!.id;

    const [stack] = await db
      .insert(dbSchema.stackTable)
      .values({
        repositoryId: hidden!.id,
        authorId: alice!.id,
        title: `${SECRET}-stack`,
      })
      .returning();
    ids.stack = stack!.id;
    const [change] = await db
      .insert(dbSchema.changeTable)
      .values({
        stackId: stack!.id,
        repositoryId: hidden!.id,
        title: `${SECRET}-change`,
      })
      .returning();
    ids.change = change!.id;
    const [check] = await db
      .insert(dbSchema.verificationCheckTable)
      .values({ changeId: change!.id, name: `${SECRET}-check` })
      .returning();
    ids.check = check!.id;

    const [rule] = await db
      .insert(dbSchema.branchProtectionRuleTable)
      .values({ repositoryId: hidden!.id, refPattern: `${SECRET}-pattern` })
      .returning();
    ids.rule = rule!.id;
    const [batch] = await db
      .insert(dbSchema.mergeBatchTable)
      .values({ repositoryId: hidden!.id })
      .returning();
    ids.batch = batch!.id;
    const [entry] = await db
      .insert(dbSchema.mergeQueueEntryTable)
      .values({ repositoryId: hidden!.id, stackId: stack!.id })
      .returning();
    ids.entry = entry!.id;

    const [dependency] = await db
      .insert(dbSchema.externalDependencyTable)
      .values({
        repositoryId: hidden!.id,
        packageManager: "npm",
        packageName: `${SECRET}-pkg`,
      })
      .returning();
    ids.dependency = dependency!.id;

    await db
      .insert(dbSchema.repositoryCollaboratorTable)
      .values({ repositoryId: hidden!.id, userId: alice!.id });

    const [relationshipType] = await db
      .insert(dbSchema.repositoryRelationshipTypeTable)
      .values({ name: `${SECRET}-type`, organizationId: workspace!.id })
      .returning();
    ids.relationshipType = relationshipType!.id;
    const [relationship] = await db
      .insert(dbSchema.repositoryRelationshipTable)
      .values({
        sourceRepositoryId: open!.id,
        targetRepositoryId: hidden!.id,
        relationshipTypeId: relationshipType!.id,
      })
      .returning();
    ids.relationship = relationship!.id;
    const [metadatum] = await db
      .insert(dbSchema.repositoryRelationshipMetadataTable)
      .values({
        relationshipId: relationship!.id,
        key: "k",
        value: `${SECRET}-meta`,
      })
      .returning();
    ids.metadatum = metadatum!.id;

    const [project] = await db
      .insert(dbSchema.projectTable)
      .values({
        ownerId: alice!.id,
        organizationId: workspace!.id,
        name: `${SECRET}-project`,
        slug: `project-${suffix}`,
      })
      .returning();
    ids.project = project!.id;
    const [projectRepository] = await db
      .insert(dbSchema.projectRepositoryTable)
      .values({ projectId: project!.id, repositoryId: workspaceOpen!.id })
      .returning();
    ids.projectRepository = projectRepository!.id;

    const [topic] = await db
      .insert(dbSchema.topicTable)
      .values({
        ownerId: alice!.id,
        organizationId: workspace!.id,
        title: `${SECRET}-topic`,
      })
      .returning();
    ids.topic = topic!.id;
    const [topicPr] = await db
      .insert(dbSchema.topicPullRequestTable)
      .values({ topicId: topic!.id, pullRequestId: openPr!.id })
      .returning();
    ids.topicPr = topicPr!.id;

    const [agent] = await db
      .insert(dbSchema.agentTable)
      .values({
        ownerId: alice!.id,
        organizationId: workspace!.id,
        name: `${SECRET}-agent`,
        slug: `agent-${suffix}`,
      })
      .returning();
    ids.agent = agent!.id;

    const [application] = await db
      .insert(dbSchema.testerApplicationTable)
      .values({ userId: alice!.id, answers: { useCase: `${SECRET}-answers` } })
      .returning();
    ids.application = application!.id;

    // a workspace whose only repository is private, which a product reads
    // through a grant
    const [privateWorkspace] = await db
      .insert(dbSchema.organizationTable)
      .values({
        idpOrganizationId: `pws-${suffix}`,
        slug: `pws-${suffix}`,
        name: `pws-${suffix}`,
      })
      .returning();
    ids.privateWorkspace = privateWorkspace!.id;
    await db
      .insert(dbSchema.organizationMemberTable)
      .values({ organizationId: privateWorkspace!.id, userId: alice!.id });
    const [privateWorkspaceRepository] = await db
      .insert(dbSchema.repositoryTable)
      .values({
        name: "private-ws",
        slug: `private-ws-${suffix}`,
        visibility: "private",
        ownerId: alice!.id,
        organizationId: privateWorkspace!.id,
      })
      .returning();
    ids.privateWorkspaceRepository = privateWorkspaceRepository!.id;
    const [product, revokedProduct] = await db
      .insert(dbSchema.userTable)
      .values(
        ["product", "revoked-product"].map((name) => ({
          identityProviderId: crypto.randomUUID(),
          name,
          username: `${name}-${suffix}`,
          email: `${name}-${suffix}@example.test`,
        })),
      )
      .returning();
    ids.product = product!.id;
    ids.revokedProduct = revokedProduct!.id;
    await db.insert(dbSchema.productRepositoryGrantTable).values([
      {
        repositoryId: privateWorkspaceRepository!.id,
        serviceUserId: product!.id,
        refPatterns: ["refs/heads/product/*"],
      },
      {
        repositoryId: privateWorkspaceRepository!.id,
        serviceUserId: revokedProduct!.id,
        refPatterns: ["refs/heads/product/*"],
        revokedAt: new Date().toISOString(),
      },
    ]);

    withPgClient = createWithPgClient({ pool });
    schema = (
      await makeSchema({
        extends: [
          PostGraphileAmberPreset,
          PgSimplifyInflectionPreset,
          PostGraphileConnectionFilterPreset,
          PgAggregatesPreset,
        ],
        plugins: [
          SmartTagPlugin,
          RepositoryReadPlugin,
          RelationFiltersPlugin,
          NoRelationOrderingPlugin,
        ],
        disablePlugins: ["PgIndexBehaviorsPlugin"],
        pgServices: [makePgService({ pool })],
      })
    ).schema;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
  });

  /** A public repository of alice's, by row id */
  const OPEN_REPOSITORY = `query ($open: UUID!) { repositories(condition: { rowId: $open }) { nodes { name`;

  test("Repository.owner does not reach the owner's private rows", async () => {
    for (const as of [null, "mallory"]) {
      const { text } = await read(
        as,
        `${OPEN_REPOSITORY}
          owner {
            authoredPullRequests { totalCount nodes { title repositoryId } }
            pullRequestsByMergedById { totalCount nodes { title } }
            authoredPullRequestComments { totalCount nodes { body } }
            reviewedPullRequestReviews { totalCount nodes { body } }
            authoredStacks { totalCount nodes { title } }
            repositoryCollaborators { totalCount nodes { repositoryId } }
            agentsByOwnerId { totalCount nodes { name } }
            projectsByOwnerId { totalCount nodes { name } }
            topicsByOwnerId { totalCount nodes { title } }
            testerApplications { totalCount nodes { answers } }
            organizationMembers { totalCount nodes { organizationId } }
          }
        } } }`,
        { open: ids.open },
      );
      expect(text).toContain(`open-pr-${suffix}`);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(ids.hidden!);
      expect(text).not.toContain(ids.workspace!);
    }
  });

  test("Repository.organization does not reach the workspace's private rows", async () => {
    const { data, text } = await read(
      "mallory",
      `query ($open: UUID!) { repositories(condition: { rowId: $open }) { nodes {
        organization {
          slug
          projects { totalCount nodes { name } }
          topics { totalCount nodes { title } }
          agents { totalCount nodes { name } }
          organizationMembers { totalCount nodes { userId } }
          repositoryRelationshipTypes { totalCount nodes { name } }
        }
      } } }`,
      { open: ids.workspaceOpen },
    );
    // the owner of a public repository stays readable, without its private rows
    const [node] = (
      data.repositories as { nodes: { organization: { slug: string } }[] }
    ).nodes;
    expect(node?.organization.slug).toBe(`ws-${suffix}`);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(ids.alice!);
  });

  test("an organization's billing and deletion fields are not in the API", async () => {
    for (const field of ["billingAccountId", "deletedAt", "deletionReason"]) {
      const result = await run(
        "alice",
        `query ($id: UUID!) { organization(rowId: $id) { ${field} } }`,
        { id: ids.workspace },
      );
      expect(result.errors?.[0]?.message).toContain(field);
    }
  });

  test("a public repository's edges do not reach a private one", async () => {
    const { text } = await read(
      "mallory",
      `${OPEN_REPOSITORY}
        repositoryRelationshipsBySourceRepositoryId { totalCount nodes { targetRepositoryId } }
      } } }`,
      { open: ids.open },
    );
    expect(text).not.toContain(ids.hidden!);
  });

  test("single-row roots return nothing for private rows", async () => {
    const { data } = await read(
      "mallory",
      `query (
        $pr: UUID!, $comment: UUID!, $review: UUID!, $stack: UUID!, $change: UUID!,
        $check: UUID!, $rule: UUID!, $batch: UUID!, $entry: UUID!, $dependency: UUID!,
        $hidden: UUID!, $alice: UUID!, $relationship: UUID!, $metadatum: UUID!,
        $relationshipType: UUID!, $project: UUID!, $projectRepository: UUID!,
        $topic: UUID!, $topicPr: UUID!, $agent: UUID!, $application: UUID!,
        $workspace: UUID!, $membership: UUID!, $idp: String!
      ) {
        pullRequest(rowId: $pr) { title }
        pullRequestComment(rowId: $comment) { body }
        pullRequestReview(rowId: $review) { body }
        stack(rowId: $stack) { title }
        change(rowId: $change) { title }
        verificationCheck(rowId: $check) { name }
        branchProtectionRule(rowId: $rule) { refPattern }
        mergeBatch(rowId: $batch) { rowId }
        mergeQueueEntry(rowId: $entry) { rowId }
        externalDependency(rowId: $dependency) { packageName }
        repositoryCollaborator(repositoryId: $hidden, userId: $alice) { repositoryId }
        repositoryRelationship(rowId: $relationship) { targetRepositoryId }
        repositoryRelationshipMetadatum(rowId: $metadatum) { value }
        repositoryRelationshipType(rowId: $relationshipType) { name }
        project(rowId: $project) { name }
        projectRepository(rowId: $projectRepository) { projectId }
        topic(rowId: $topic) { title }
        topicPullRequest(rowId: $topicPr) { topicId }
        agent(rowId: $agent) { name }
        testerApplication(rowId: $application) { answers }
        organization(rowId: $workspace) { slug }
        organizationByIdpOrganizationId(idpOrganizationId: $idp) { slug }
        organizationMember(rowId: $membership) { userId }
      }`,
      {
        pr: ids.hiddenPr,
        comment: ids.comment,
        review: ids.review,
        stack: ids.stack,
        change: ids.change,
        check: ids.check,
        rule: ids.rule,
        batch: ids.batch,
        entry: ids.entry,
        dependency: ids.dependency,
        hidden: ids.hidden,
        alice: ids.alice,
        relationship: ids.relationship,
        metadatum: ids.metadatum,
        relationshipType: ids.relationshipType,
        project: ids.project,
        projectRepository: ids.projectRepository,
        topic: ids.topic,
        topicPr: ids.topicPr,
        agent: ids.agent,
        application: ids.application,
        workspace: ids.hiddenWorkspace,
        membership: ids.membership,
        idp: `hws-${suffix}`,
      },
    );
    for (const [field, value] of Object.entries(data)) {
      expect([field, value]).toEqual([field, null]);
    }
  });

  test("*ById and node(id) return nothing for private rows", async () => {
    const lookups = [
      ["pullRequestById", "PullRequest", ids.hiddenPr, "title"],
      ["pullRequestCommentById", "PullRequestComment", ids.comment, "body"],
      ["pullRequestReviewById", "PullRequestReview", ids.review, "body"],
      ["stackById", "Stack", ids.stack, "title"],
      ["changeById", "Change", ids.change, "title"],
      ["verificationCheckById", "VerificationCheck", ids.check, "name"],
      ["agentById", "Agent", ids.agent, "name"],
      ["projectById", "Project", ids.project, "name"],
      ["topicById", "Topic", ids.topic, "title"],
      [
        "testerApplicationById",
        "TesterApplication",
        ids.application,
        "answers",
      ],
    ] as const;
    for (const [field, type, rowId, column] of lookups) {
      const id = nodeId(type, rowId!);
      const { data } = await read(
        "mallory",
        `query ($id: ID!) {
          byId: ${field}(id: $id) { ${column} }
          node(id: $id) { ... on ${type} { ${column} } }
        }`,
        { id },
      );
      expect([field, data]).toEqual([field, { byId: null, node: null }]);
    }
  });

  test("root lists stay scoped, including tester applications", async () => {
    const { text } = await read(
      "mallory",
      `query {
        testerApplications { totalCount nodes { answers } }
        pullRequests { nodes { title } }
        organizationMembers { totalCount }
      }`,
    );
    expect(text).not.toContain(SECRET);
  });

  test("the owner still reads their own private rows on every path", async () => {
    const { text } = await read(
      "alice",
      `query ($open: UUID!, $pr: UUID!, $stack: UUID!, $application: UUID!) {
        repositories(condition: { rowId: $open }) { nodes {
          owner {
            authoredPullRequests { nodes { title } }
            authoredStacks { nodes { title changes { nodes { title verificationChecks { nodes { name } } } } } }
            agentsByOwnerId { nodes { name } }
            projectsByOwnerId { nodes { name } }
            topicsByOwnerId { nodes { title } }
            testerApplications { nodes { answers } }
          }
          repositoryRelationshipsBySourceRepositoryId { nodes { targetRepositoryId } }
        } }
        pullRequest(rowId: $pr) { pullRequestComments { nodes { body } } pullRequestReviews { nodes { body } } }
        stack(rowId: $stack) { mergeQueueEntries { totalCount } }
        testerApplication(rowId: $application) { answers }
      }`,
      {
        open: ids.open,
        pr: ids.hiddenPr,
        stack: ids.stack,
        application: ids.application,
      },
    );
    for (const marker of [
      "-pr",
      "-comment",
      "-review",
      "-stack",
      "-change",
      "-check",
      "-agent",
      "-project",
      "-topic",
      "-answers",
    ]) {
      expect(text).toContain(`${SECRET}${marker}`);
    }
    expect(text).toContain(ids.hidden!);
  });

  describe("organization rule", () => {
    const ORGANIZATION = `query ($id: UUID!) { organization(rowId: $id) { slug } }`;

    /** The organization's slug as `as` reads it, or null when hidden */
    const slugAs = async (
      as: string | null,
      organization: string,
      tokenRepositories?: string[],
    ) => {
      const { data } = await read(
        as,
        ORGANIZATION,
        { id: ids[organization] },
        tokenRepositories,
      );
      return (data.organization as { slug: string } | null)?.slug ?? null;
    };

    test("a workspace with only private repositories is hidden from a non-member", async () => {
      for (const as of [null, "mallory", "revokedProduct"]) {
        expect([as, await slugAs(as, "privateWorkspace")]).toEqual([as, null]);
      }
      // nor reachable by its idp id or a connection
      const { text } = await read(
        "mallory",
        `query ($idp: String!) {
          organizationByIdpOrganizationId(idpOrganizationId: $idp) { slug }
          repositories { nodes { organization { slug } } }
        }`,
        { idp: `pws-${suffix}` },
      );
      expect(text).not.toContain(`pws-${suffix}`);
    });

    test("a workspace with one public repository is visible to anyone", async () => {
      for (const as of [null, "mallory", "product"]) {
        expect([as, await slugAs(as, "workspace")]).toEqual([
          as,
          `ws-${suffix}`,
        ]);
      }
    });

    test("a member sees their workspace, even with no repository in it", async () => {
      expect(await slugAs("alice", "privateWorkspace")).toBe(`pws-${suffix}`);
      expect(await slugAs("alice", "hiddenWorkspace")).toBe(`${SECRET}-ws`);
    });

    test("a product sees the workspace of a repository it holds a grant on", async () => {
      expect(await slugAs("product", "privateWorkspace")).toBe(`pws-${suffix}`);
      expect(await slugAs("product", "hiddenWorkspace")).toBeNull();
    });

    test("a confined token sees a workspace through its repositories only, membership aside", async () => {
      // the public repository is outside the token, so it no longer shows the
      // workspace
      expect(await slugAs("mallory", "workspace", ["open"])).toBeNull();
      expect(await slugAs("mallory", "workspace", ["workspaceOpen"])).toBe(
        `ws-${suffix}`,
      );
      expect(await slugAs("mallory", "workspace", [])).toBeNull();
      expect(await slugAs("product", "privateWorkspace", ["open"])).toBeNull();
      // membership is not repository-derived, so confinement leaves it
      expect(await slugAs("alice", "privateWorkspace", ["open"])).toBe(
        `pws-${suffix}`,
      );
    });
  });
});
