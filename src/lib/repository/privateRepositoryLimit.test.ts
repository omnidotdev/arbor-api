import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import { repositoryPatchSetsVisibility } from "lib/graphql/plugins/authorization/Repository.plugin";
import { createRepository } from "./createRepository";
import { makeWorkspaceRepositoryPrivate } from "./privateRepositoryLimit";
import { setRepositoryVisibility } from "./setRepositoryVisibility";
import { transferRepository } from "./transferRepository";

import type { OrganizationClaim } from "@omnidotdev/providers";
import type { PrivateRepositoryLimitCheck } from "./privateRepositoryLimit";

type Row = { id: string; organizationId: string; visibility: string };

/**
 * A stub of the transaction surface, over plain rows. Records the order of
 * the lock, the reads, and the write
 */
const dbWith = (rows: Row[]) => {
  const steps: string[] = [];
  const pick = (
    where: (
      table: Record<string, string>,
      ops: {
        and: (...all: Array<[string, unknown]>) => Array<[string, unknown]>;
        eq: (col: string, val: unknown) => [string, unknown];
      },
    ) => Array<[string, unknown]>,
  ) => {
    const pairs = where(new Proxy({}, { get: (_t, key) => String(key) }), {
      and: (...all) => all,
      eq: (col, val) => [col, val],
    });
    return rows.filter((row) =>
      pairs.every(([col, val]) => row[col as keyof Row] === val),
    );
  };
  const tx = {
    execute: async () => {
      steps.push("lock");
    },
    query: {
      repositoryTable: {
        findFirst: async ({ where }: { where: Parameters<typeof pick>[0] }) => {
          steps.push("read");
          return pick(where)[0] ?? null;
        },
        findMany: async ({ where }: { where: Parameters<typeof pick>[0] }) => {
          steps.push("count");
          return pick(where);
        },
      },
    },
    update: () => ({
      set: (values: Partial<Row>) => ({
        where: () => ({
          returning: async () => {
            steps.push("write");
            return [{ ...rows[0], ...values }];
          },
        }),
      }),
    }),
  };
  const db = {
    transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  } as unknown as Parameters<typeof makeWorkspaceRepositoryPrivate>[0];
  return { db, steps };
};

const target = { organizationId: "org-ws", repositoryId: "repo-a" };

describe("makeWorkspaceRepositoryPrivate", () => {
  test("locks the workspace, counts its private repositories, asks the plan, then writes", async () => {
    const { db, steps } = dbWith([
      { id: "repo-a", organizationId: "org-ws", visibility: "public" },
      { id: "repo-b", organizationId: "org-ws", visibility: "private" },
      { id: "repo-c", organizationId: "org-other", visibility: "private" },
    ]);
    const asked: Array<[string, number]> = [];

    const outcome = await makeWorkspaceRepositoryPrivate(
      db,
      target,
      async (organizationId, count) => {
        asked.push([organizationId, count]);
        return true;
      },
    );

    expect(outcome.status).toBe("made_private");
    expect(asked).toEqual([["org-ws", 1]]);
    expect(steps).toEqual(["lock", "read", "count", "write"]);
  });

  test("refuses when the plan has no room, writing nothing", async () => {
    const { db, steps } = dbWith([
      { id: "repo-a", organizationId: "org-ws", visibility: "public" },
    ]);

    expect(
      await makeWorkspaceRepositoryPrivate(db, target, async () => false),
    ).toEqual({ status: "limit_reached" });
    expect(steps).not.toContain("write");
  });

  test("an already private repository is neither counted nor written", async () => {
    const { db, steps } = dbWith([
      { id: "repo-a", organizationId: "org-ws", visibility: "private" },
    ]);

    expect(
      await makeWorkspaceRepositoryPrivate(db, target, async () => true),
    ).toEqual({ status: "already_private" });
    expect(steps).toEqual(["lock", "read"]);
  });

  test("a repository outside the workspace is not found", async () => {
    const { db } = dbWith([
      { id: "repo-a", organizationId: "org-other", visibility: "public" },
    ]);

    expect(
      await makeWorkspaceRepositoryPrivate(db, target, async () => true),
    ).toEqual({ status: "not_found" });
  });
});

describe("repositoryPatchSetsVisibility", () => {
  test("any patch that names a visibility, which updateRepository refuses", () => {
    expect(repositoryPatchSetsVisibility({ visibility: "PRIVATE" })).toBe(true);
    expect(repositoryPatchSetsVisibility({ visibility: "PUBLIC" })).toBe(true);
    expect(repositoryPatchSetsVisibility({ visibility: null })).toBe(true);
    expect(repositoryPatchSetsVisibility({ description: "x" })).toBe(false);
    expect(repositoryPatchSetsVisibility(null)).toBe(false);
    expect(repositoryPatchSetsVisibility(undefined)).toBe(false);
  });
});

/**
 * Against a real, migrated Postgres: requests racing for the last private
 * repository a workspace's plan allows (making one private, creating one
 * private, moving a private one in) take it one at a time, so only one wins.
 * Set PRIVATE_LIMIT_TEST_DATABASE_URL to a throwaway database to run it (its
 * tables are truncated); skipped otherwise
 */
const TEST_DATABASE_URL = process.env.PRIVATE_LIMIT_TEST_DATABASE_URL;

describe.skipIf(!TEST_DATABASE_URL)("private limit against Postgres", () => {
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  const ids = {
    owner: "",
    workspace: "",
    otherWorkspace: "",
    first: "",
    second: "",
  };

  /**
   * A plan allowing one private repository, slow to answer, so an unlocked
   * count would let every racer see zero before any of them writes
   */
  const oneAllowed: PrivateRepositoryLimitCheck = async (_org, count) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return count < 1;
  };

  /** An owner's claim on a workspace, as a session carries it */
  const ownerOf = (idpOrganizationId: string): OrganizationClaim => ({
    id: idpOrganizationId,
    name: idpOrganizationId,
    slug: idpOrganizationId,
    type: "team",
    roles: ["owner"],
    teams: [],
  });

  /** A fresh workspace with no repositories, as its organization row */
  const freshWorkspace = async (slug: string) => {
    const [workspace] = await db
      .insert(schema.organizationTable)
      .values({ idpOrganizationId: `idp-${slug}`, slug })
      .returning();
    return workspace!;
  };

  /** How many private repositories a workspace holds now */
  const privateIn = async (organizationId: string) =>
    (
      await db.query.repositoryTable.findMany({
        where: (table, { and, eq }) =>
          and(
            eq(table.organizationId, organizationId),
            eq(table.visibility, "private"),
          ),
      })
    ).length;

  const realDb = () =>
    db as unknown as Parameters<typeof createRepository>[0]["db"];

  beforeAll(async () => {
    // Room for both transactions at once, so only the lock serializes them
    pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 4 });
    db = drizzle({ client: pool, schema, casing: "snake_case" });

    await migrate(db, {
      migrationsFolder: join(import.meta.dir, "../../generated/drizzle"),
    });

    const tables = await db.execute<{ tablename: string }>(
      sql`select tablename from pg_tables where schemaname = 'public'`,
    );
    const names = tables.rows.map((row) => `"${row.tablename}"`).join(", ");
    if (names) await db.execute(sql.raw(`truncate ${names} cascade`));

    const [owner] = await db
      .insert(schema.userTable)
      .values({
        identityProviderId: "77777777-7777-4777-8777-777777777777",
        name: "owner",
        username: "limit-owner",
        email: "limit-owner@example.test",
      })
      .returning();
    const [workspace, otherWorkspace] = await db
      .insert(schema.organizationTable)
      .values([
        { idpOrganizationId: "idp-limit-ws", slug: "limit-ws" },
        { idpOrganizationId: "idp-limit-other", slug: "limit-other" },
      ])
      .returning();
    const [first, second] = await db
      .insert(schema.repositoryTable)
      .values(
        [
          ["site-first", workspace!.id, "public"],
          ["site-second", workspace!.id, "public"],
          ["elsewhere", otherWorkspace!.id, "private"],
        ].map(([slug, organizationId, visibility]) => ({
          name: slug!,
          slug: slug!,
          visibility: visibility as "public" | "private",
          ownerId: owner!.id,
          organizationId: organizationId!,
        })),
      )
      .returning();

    ids.owner = owner!.id;
    ids.workspace = workspace!.id;
    ids.otherWorkspace = otherWorkspace!.id;
    ids.first = first!.id;
    ids.second = second!.id;
  });

  afterAll(async () => {
    await pool?.end();
  });

  test("two requests for the last private slot: exactly one wins", async () => {
    const typed = db as unknown as Parameters<
      typeof makeWorkspaceRepositoryPrivate
    >[0];

    const outcomes = await Promise.all(
      [ids.first, ids.second].map((repositoryId) =>
        makeWorkspaceRepositoryPrivate(
          typed,
          { organizationId: ids.workspace, repositoryId },
          oneAllowed,
        ),
      ),
    );

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      "limit_reached",
      "made_private",
    ]);
    const privateInWorkspace = await db.query.repositoryTable.findMany({
      where: (table, { and, eq }) =>
        and(
          eq(table.organizationId, ids.workspace),
          eq(table.visibility, "private"),
        ),
    });
    expect(privateInWorkspace).toHaveLength(1);
  });

  /** Create a private repository in a workspace, as its owner */
  const createPrivate = (
    workspace: { id: string; idpOrganizationId: string },
    slug: string,
    checkLimit: PrivateRepositoryLimitCheck = oneAllowed,
  ) =>
    createRepository({
      observer: { id: ids.owner },
      organizations: [ownerOf(workspace.idpOrganizationId)],
      claimsSource: "identity",
      input: {
        name: slug,
        slug,
        visibility: "private",
        organizationId: workspace.id,
      },
      db: realDb(),
      initStorage: async () => true,
      checkLimit,
    });

  /** Move a repository into a workspace, as the owner of both */
  const moveInto = (
    repositoryId: string,
    from: { idpOrganizationId: string },
    to: { idpOrganizationId: string },
  ) =>
    transferRepository({
      observer: { id: ids.owner, username: "limit-owner" },
      organizations: [
        ownerOf(from.idpOrganizationId),
        ownerOf(to.idpOrganizationId),
      ],
      claimsSource: "identity",
      input: { rowId: repositoryId, toIdpOrganizationId: to.idpOrganizationId },
      db: realDb(),
      relocate: async () => true,
      checkLimit: oneAllowed,
      checkStorage: async () => true,
    });

  /** Private repositories in a source workspace, ready to move */
  const privateRepositoriesIn = async (
    workspace: { id: string },
    slugs: string[],
  ) =>
    db
      .insert(schema.repositoryTable)
      .values(
        slugs.map((slug) => ({
          name: slug,
          slug,
          visibility: "private" as const,
          ownerId: ids.owner,
          organizationId: workspace.id,
        })),
      )
      .returning();

  test("two private creations for the last slot: exactly one is created", async () => {
    const workspace = await freshWorkspace("race-create");

    const results = await Promise.all([
      createPrivate(workspace, "create-a"),
      createPrivate(workspace, "create-b"),
    ]);

    expect(results.filter((result) => result.error === null)).toHaveLength(1);
    expect(results.map((result) => result.error)).toContain(
      "Maximum number of private repositories reached for your plan",
    );
    expect(await privateIn(workspace.id)).toBe(1);
  });

  test("two private moves into the last slot: exactly one moves", async () => {
    const source = await freshWorkspace("race-move-source");
    const target = await freshWorkspace("race-move-target");
    const [a, b] = await privateRepositoriesIn(source, ["move-a", "move-b"]);

    const results = await Promise.all([
      moveInto(a!.id, source, target),
      moveInto(b!.id, source, target),
    ]);

    expect(results.filter((result) => result.error === null)).toHaveLength(1);
    expect(results.map((result) => result.error)).toContain(
      "The target workspace has reached its plan's private repository limit",
    );
    expect(await privateIn(target.id)).toBe(1);
    // the refused one stayed where it was
    expect(await privateIn(source.id)).toBe(1);
  });

  test("a private creation and a private move racing for the last slot: exactly one lands", async () => {
    const source = await freshWorkspace("race-mixed-source");
    const target = await freshWorkspace("race-mixed-target");
    const [moving] = await privateRepositoriesIn(source, ["mixed-move"]);

    // The creation answers slowest, so an unlocked move would count the
    // target before the creation lands and both would take the slot
    const slowOneAllowed: PrivateRepositoryLimitCheck = async (_org, count) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return count < 1;
    };
    const [created, moved] = await Promise.all([
      createPrivate(target, "mixed-create", slowOneAllowed),
      moveInto(moving!.id, source, target),
    ]);

    expect([created.error, moved.error].filter((e) => e === null)).toHaveLength(
      1,
    );
    expect(await privateIn(target.id)).toBe(1);
  });

  test("two members making repositories private for the last slot: exactly one lands", async () => {
    const workspace = await freshWorkspace("race-visibility");
    const [a, b] = await db
      .insert(schema.repositoryTable)
      .values(
        ["visibility-a", "visibility-b"].map((slug) => ({
          name: slug,
          slug,
          visibility: "public" as const,
          ownerId: ids.owner,
          organizationId: workspace.id,
        })),
      )
      .returning();

    const results = await Promise.all(
      [a!, b!].map((repository) =>
        setRepositoryVisibility({
          observer: { id: ids.owner },
          organizations: [ownerOf(workspace.idpOrganizationId)],
          input: { rowId: repository.id, visibility: "private" },
          db: realDb() as never,
          checkLimit: oneAllowed,
          reindex: async () => {},
        }),
      ),
    );

    expect(results.filter((result) => result.error === null)).toHaveLength(1);
    expect(results.map((result) => result.error)).toContain(
      "Maximum number of private repositories reached for your plan",
    );
    expect(await privateIn(workspace.id)).toBe(1);
  });
});
