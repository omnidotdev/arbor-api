import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import { repositoryPatchMakesPrivate } from "lib/graphql/plugins/authorization/Repository.plugin";
import { makeWorkspaceRepositoryPrivate } from "./privateRepositoryLimit";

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

describe("repositoryPatchMakesPrivate", () => {
  test("only a patch that sets private visibility", () => {
    expect(repositoryPatchMakesPrivate({ visibility: "private" })).toBe(true);
    expect(repositoryPatchMakesPrivate({ visibility: "PRIVATE" })).toBe(true);
    expect(repositoryPatchMakesPrivate({ visibility: "public" })).toBe(false);
    expect(repositoryPatchMakesPrivate({ description: "x" })).toBe(false);
    expect(repositoryPatchMakesPrivate(null)).toBe(false);
    expect(repositoryPatchMakesPrivate(undefined)).toBe(false);
  });
});

/**
 * Against a real, migrated Postgres: two requests racing to make the last
 * private repository a workspace's plan allows take it one at a time, so only
 * one wins. Set PRIVATE_LIMIT_TEST_DATABASE_URL to a throwaway database to run
 * it (its tables are truncated); skipped otherwise
 */
const TEST_DATABASE_URL = process.env.PRIVATE_LIMIT_TEST_DATABASE_URL;

describe.skipIf(!TEST_DATABASE_URL)("private limit against Postgres", () => {
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  const ids = { workspace: "", otherWorkspace: "", first: "", second: "" };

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

    ids.workspace = workspace!.id;
    ids.otherWorkspace = otherWorkspace!.id;
    ids.first = first!.id;
    ids.second = second!.id;
  });

  afterAll(async () => {
    await pool?.end();
  });

  test("two requests for the last private slot: exactly one wins", async () => {
    // A plan allowing one private repository, slow to answer, so an unlocked
    // count would let both requests see zero before either writes
    const oneAllowed: PrivateRepositoryLimitCheck = async (_org, count) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return count < 1;
    };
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
});
