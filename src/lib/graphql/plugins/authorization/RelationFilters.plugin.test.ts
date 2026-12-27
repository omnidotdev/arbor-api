import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { PgAggregatesPreset } from "@graphile/pg-aggregates";
import { PgSimplifyInflectionPreset } from "@graphile/simplify-inflection";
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
import RepositoryReadPlugin from "./RepositoryRead.plugin";
import SmartTagPlugin from "./SmartTag.plugin";

import type { GraphQLSchema } from "graphql";

/**
 * Relation filters against a real, migrated Postgres.
 *
 * A relation filter's subquery skips RepositoryReadPlugin, so from a public
 * repository a caller could test its owner's private repositories (or a
 * workspace's) and read them out a prefix at a time. With the plugin, those
 * filters are refused by validation, and the whitelisted `@owner/slug` lookups
 * the app makes still work, under the same read scope. Set
 * RELATION_FILTER_TEST_DATABASE_URL to a throwaway database to run it (rows
 * are added, never truncated); skipped otherwise
 */
const TEST_DATABASE_URL = process.env.RELATION_FILTER_TEST_DATABASE_URL;

type Result = {
  data?: Record<string, any> | null;
  errors?: ReadonlyArray<{ message: string }>;
};

describe.skipIf(!TEST_DATABASE_URL)("relation filters", () => {
  let pool: Pool;
  let guarded: GraphQLSchema;
  let unguarded: GraphQLSchema;
  let withPgClient: ReturnType<typeof createWithPgClient>;

  const suffix = crypto.randomUUID().slice(0, 8);
  const ids: Record<string, string> = {};

  const buildSchema = async (plugins: GraphileConfig.Plugin[]) =>
    (
      await makeSchema({
        extends: [
          PostGraphileAmberPreset,
          PgSimplifyInflectionPreset,
          PostGraphileConnectionFilterPreset,
          PgAggregatesPreset,
        ],
        plugins: [SmartTagPlugin, RepositoryReadPlugin, ...plugins],
        disablePlugins: ["PgIndexBehaviorsPlugin"],
        pgServices: [makePgService({ pool })],
      })
    ).schema;

  const run = (
    schema: GraphQLSchema,
    as: string,
    source: string,
    variableValues: Record<string, unknown> = {},
  ) =>
    grafast({
      schema,
      source,
      variableValues,
      contextValue: {
        withPgClient,
        pgSettings: null,
        observer: { id: ids[as] },
        tokenRepositoryIds: null,
      },
    }) as Promise<Result>;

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

    const [alice, mallory, carol] = await db
      .insert(dbSchema.userTable)
      .values(
        ["alice", "mallory", "carol"].map((name) => ({
          identityProviderId: crypto.randomUUID(),
          name,
          username: `${name}-${suffix}`,
          email: `${name}-${suffix}@example.test`,
        })),
      )
      .returning();
    ids.alice = alice!.id;
    ids.mallory = mallory!.id;
    ids.carol = carol!.id;

    const [workspace] = await db
      .insert(dbSchema.organizationTable)
      .values({ idpOrganizationId: `ws-${suffix}`, slug: `ws-${suffix}` })
      .returning();
    await db
      .insert(dbSchema.organizationMemberTable)
      .values({ organizationId: workspace!.id, userId: alice!.id });

    const [open, hidden, shared, workspaceOpen, workspaceHidden] = await db
      .insert(dbSchema.repositoryTable)
      .values([
        {
          name: "open",
          slug: "open",
          visibility: "public",
          ownerId: alice!.id,
        },
        {
          name: "secret-plans",
          slug: "secret-plans",
          visibility: "private",
          ownerId: alice!.id,
        },
        {
          name: "shared",
          slug: "shared",
          visibility: "private",
          ownerId: alice!.id,
        },
        {
          name: "site",
          slug: "site",
          visibility: "public",
          ownerId: alice!.id,
          organizationId: workspace!.id,
        },
        {
          name: "payroll",
          slug: "payroll",
          visibility: "private",
          ownerId: alice!.id,
          organizationId: workspace!.id,
        },
      ])
      .returning();
    ids.open = open!.id;
    ids.hidden = hidden!.id;
    ids.shared = shared!.id;
    ids.workspaceOpen = workspaceOpen!.id;
    ids.workspaceHidden = workspaceHidden!.id;

    // Carol collaborates on one of Alice's private repositories
    await db.insert(dbSchema.repositoryCollaboratorTable).values({
      repositoryId: shared!.id,
      userId: carol!.id,
      permission: "read",
    });

    await db.insert(dbSchema.pullRequestTable).values([
      {
        number: 1,
        repositoryId: open!.id,
        authorId: alice!.id,
        title: "Public change",
        sourceBranch: "feature",
        targetBranch: "master",
      },
      {
        number: 1,
        repositoryId: hidden!.id,
        authorId: alice!.id,
        title: "Private change",
        sourceBranch: "feature",
        targetBranch: "master",
      },
    ]);

    await db.insert(dbSchema.projectTable).values({
      ownerId: alice!.id,
      organizationId: workspace!.id,
      name: "Platform",
      slug: "platform",
      visibility: "private",
    });

    withPgClient = createWithPgClient({ pool });
    guarded = await buildSchema([
      RelationFiltersPlugin,
      NoRelationOrderingPlugin,
    ]);
    unguarded = await buildSchema([]);
  });

  afterAll(async () => {
    await withPgClient?.release?.();
    await pool?.end();
  });

  /** Public repositories of Alice's whose owner has a private one named `prefix...` */
  const OWNER_PROBE = `
    query ($owner: String!, $prefix: String!) {
      repositories(filter: {
        slug: { equalTo: "open" }
        owner: {
          username: { equalTo: $owner }
          repositoriesByOwnerId: { some: { name: { startsWith: $prefix } } }
        }
      }) { nodes { rowId } }
    }
  `;

  describe("leaking filters", () => {
    test("without the plugin, the owner probe reads a private repository name", async () => {
      const owner = `alice-${suffix}`;
      const hit = await run(unguarded, "mallory", OWNER_PROBE, {
        owner,
        prefix: "secret",
      });
      const miss = await run(unguarded, "mallory", OWNER_PROBE, {
        owner,
        prefix: "nothing",
      });

      expect(hit.errors).toBeUndefined();
      expect(hit.data?.repositories.nodes).toEqual([{ rowId: ids.open }]);
      expect(miss.data?.repositories.nodes).toEqual([]);
    });

    test("refuses filtering a repository by its owner's other repositories", async () => {
      const result = await run(guarded, "mallory", OWNER_PROBE, {
        owner: `alice-${suffix}`,
        prefix: "secret",
      });

      expect(result.data ?? null).toBeNull();
      expect(result.errors?.[0]?.message).toContain("repositoriesByOwnerId");
    });

    test("refuses filtering a repository by its workspace's other repositories", async () => {
      const result = await run(
        guarded,
        "mallory",
        `query ($ws: String!) {
          repositories(filter: {
            organization: {
              slug: { equalTo: $ws }
              repositories: { some: { name: { startsWith: "pay" } } }
            }
          }) { nodes { rowId } }
        }`,
        { ws: `ws-${suffix}` },
      );

      expect(result.data ?? null).toBeNull();
      expect(result.errors?.[0]?.message).toContain("repositories");
    });

    test("refuses filtering by collaborators", async () => {
      const result = await run(
        guarded,
        "mallory",
        `query ($userId: UUID!) {
          repositories(filter: {
            repositoryCollaborators: { some: { userId: { equalTo: $userId } } }
          }) { nodes { rowId } }
        }`,
        { userId: ids.carol },
      );

      expect(result.data ?? null).toBeNull();
      expect(result.errors?.[0]?.message).toContain("repositoryCollaborators");
    });

    test("refuses reaching back out of a whitelisted edge", async () => {
      const result = await run(
        guarded,
        "mallory",
        `{
          pullRequests(filter: {
            repository: { pullRequests: { some: { title: { startsWith: "Private" } } } }
          }) { nodes { rowId } }
        }`,
      );

      expect(result.data ?? null).toBeNull();
      expect(result.errors?.[0]?.message).toContain("pullRequests");
    });

    test("refuses ordering by an aggregate over related rows", async () => {
      const result = await run(
        guarded,
        "mallory",
        `{ repositories(orderBy: PULL_REQUESTS_COUNT_DESC) { nodes { rowId } } }`,
      );

      expect(result.data ?? null).toBeNull();
      expect(result.errors?.[0]?.message).toContain("PULL_REQUESTS_COUNT_DESC");
    });
  });

  describe("legitimate queries", () => {
    test("finds a repository by @owner/slug through its owner or workspace", async () => {
      const query = `
        query ($owner: String!, $slug: String!) {
          repositories(filter: {
            slug: { equalTo: $slug }
            or: [
              { owner: { username: { equalTo: $owner } } }
              { organization: { slug: { equalTo: $owner } } }
              { organization: { idpOrganizationId: { equalTo: $owner } } }
            ]
          }, first: 1) { nodes { rowId } }
        }
      `;

      const personal = await run(guarded, "mallory", query, {
        owner: `alice-${suffix}`,
        slug: "open",
      });
      const workspace = await run(guarded, "mallory", query, {
        owner: `ws-${suffix}`,
        slug: "site",
      });

      expect(personal.errors).toBeUndefined();
      expect(personal.data?.repositories.nodes).toEqual([{ rowId: ids.open }]);
      expect(workspace.data?.repositories.nodes).toEqual([
        { rowId: ids.workspaceOpen },
      ]);
    });

    test("still scopes a whitelisted lookup to what the caller may read", async () => {
      const query = `
        query ($owner: String!) {
          repositories(filter: { owner: { username: { equalTo: $owner } } }) {
            nodes { rowId }
          }
        }
      `;

      const outsider = await run(guarded, "mallory", query, {
        owner: `alice-${suffix}`,
      });
      const owner = await run(guarded, "alice", query, {
        owner: `alice-${suffix}`,
      });

      expect(
        outsider.data?.repositories.nodes.map(
          (n: { rowId: string }) => n.rowId,
        ),
      ).toEqual(expect.arrayContaining([ids.open, ids.workspaceOpen]));
      expect(outsider.data?.repositories.nodes).toHaveLength(2);
      expect(owner.data?.repositories.nodes).toHaveLength(5);
    });

    test("lists a workspace's repositories by its slug, under the read scope", async () => {
      const query = `
        query ($ws: String!) {
          repositories(filter: { organization: { slug: { equalTo: $ws } } }) {
            nodes { rowId }
          }
        }
      `;

      const member = await run(guarded, "alice", query, { ws: `ws-${suffix}` });
      const outsider = await run(guarded, "mallory", query, {
        ws: `ws-${suffix}`,
      });

      expect(member.data?.repositories.nodes).toHaveLength(2);
      expect(outsider.data?.repositories.nodes).toEqual([
        { rowId: ids.workspaceOpen },
      ]);
    });

    test("filters pull requests, stacks and queue entries by their repository's @owner/slug", async () => {
      const result = await run(
        guarded,
        "mallory",
        `query ($owner: String!) {
          pullRequests(filter: {
            repository: { owner: { username: { equalTo: $owner } } }
          }) { nodes { title } }
          stacks(filter: {
            repository: { slug: { equalTo: "open" }, owner: { username: { equalTo: $owner } } }
          }) { totalCount }
          mergeQueueEntries(filter: {
            repository: { slug: { equalTo: "open" }, organization: { slug: { equalTo: $owner } } }
          }) { totalCount }
        }`,
        { owner: `alice-${suffix}` },
      );

      expect(result.errors).toBeUndefined();
      expect(result.data?.pullRequests.nodes).toEqual([
        { title: "Public change" },
      ]);
    });

    test("finds a project by @owner/slug", async () => {
      const query = `
        query ($owner: String!) {
          projects(filter: {
            slug: { equalTo: "platform" }
            or: [
              { owner: { username: { equalTo: $owner } } }
              { organization: { slug: { equalTo: $owner } } }
            ]
          }) { nodes { name } }
        }
      `;

      const byWorkspace = await run(guarded, "alice", query, {
        owner: `ws-${suffix}`,
      });
      const outsider = await run(guarded, "mallory", query, {
        owner: `ws-${suffix}`,
      });

      expect(byWorkspace.errors).toBeUndefined();
      expect(byWorkspace.data?.projects.nodes).toEqual([{ name: "Platform" }]);
      expect(outsider.data?.projects.nodes).toEqual([]);
    });

    test("lists the repositories a caller owns or collaborates on, without a relation filter", async () => {
      const collaborations = await run(
        guarded,
        "carol",
        `query ($userId: UUID!) {
          repositoryCollaborators(condition: { userId: $userId }) {
            nodes { repositoryId }
          }
        }`,
        { userId: ids.carol },
      );
      const repositoryIds =
        collaborations.data?.repositoryCollaborators.nodes.map(
          (node: { repositoryId: string }) => node.repositoryId,
        );

      const result = await run(
        guarded,
        "carol",
        `query ($userId: UUID!, $repositoryIds: [UUID!]!) {
          repositories(filter: {
            or: [
              { ownerId: { equalTo: $userId } }
              { rowId: { in: $repositoryIds } }
            ]
          }) { nodes { rowId } }
        }`,
        { userId: ids.carol, repositoryIds },
      );

      expect(result.errors).toBeUndefined();
      expect(result.data?.repositories.nodes).toEqual([{ rowId: ids.shared }]);
    });
  });
});
