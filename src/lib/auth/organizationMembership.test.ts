import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { PgDialect } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { sql as pgSql } from "postgraphile/pg-sql2";

import * as schema from "lib/db/schema";
import { repositoryVisibleTo } from "lib/graphql/plugins/authorization/RepositoryRead.plugin";
import {
  MEMBERSHIP_TTL_MS,
  SYNC_THROTTLE_MS,
  isMembershipFresh,
  readOrganizationClaims,
  refreshMembershipsFromDirectory,
  removeOrganizationMembership,
  removeOrganizationMemberships,
  shouldSync,
  sweepStaleMemberships,
  syncOrganizationMemberships,
  toOrganizationClaims,
} from "./organizationMembership";

import type { OrganizationClaim } from "@omnidotdev/providers";
import type { SQL } from "drizzle-orm";
import type {
  WorkspaceDirectory,
  WorkspaceRole,
} from "lib/authz/workspaceDirectory";

/** A directory listing exactly these workspaces, at these roles */
const directoryListing = (
  workspaces: Record<string, WorkspaceRole>,
): WorkspaceDirectory => ({
  workspacesOf: async () => Object.keys(workspaces),
  rolesIn: async (_sub, ids) =>
    new Map(ids.map((id) => [id, workspaces[id] ?? "member"])),
});

describe("isMembershipFresh", () => {
  const now = Date.parse("2026-07-29T12:00:00.000Z");

  test("membership synced just now is fresh", () => {
    expect(isMembershipFresh(new Date(now).toISOString(), now)).toBe(true);
  });

  test("membership synced within the window is fresh", () => {
    const synced = new Date(now - MEMBERSHIP_TTL_MS + 60_000).toISOString();
    expect(isMembershipFresh(synced, now)).toBe(true);
  });

  test("membership older than the window is stale", () => {
    // a user removed from an org keeps cached access only until this expires
    const synced = new Date(now - MEMBERSHIP_TTL_MS - 1).toISOString();
    expect(isMembershipFresh(synced, now)).toBe(false);
  });

  test("a missing sync timestamp is treated as stale", () => {
    expect(isMembershipFresh(null, now)).toBe(false);
  });

  test("an unparseable timestamp is treated as stale", () => {
    expect(isMembershipFresh("not-a-date", now)).toBe(false);
  });
});

describe("toOrganizationClaims", () => {
  const now = Date.parse("2026-07-29T12:00:00.000Z");
  const fresh = new Date(now).toISOString();
  const stale = new Date(now - MEMBERSHIP_TTL_MS - 1).toISOString();

  test("maps a membership row to the claim shape consumers expect", () => {
    const claims = toOrganizationClaims(
      [
        {
          roles: ["admin"],
          syncedAt: fresh,
          organization: {
            idpOrganizationId: "idp-org-1",
            name: "Omni",
            slug: "omni",
          },
        },
      ],
      now,
    );

    expect(claims).toHaveLength(1);
    // `id` is the IDP organization id, which is what access checks compare on
    expect(claims[0]?.id).toBe("idp-org-1");
    expect(claims[0]?.roles).toEqual(["admin"]);
    expect(claims[0]?.slug).toBe("omni");
  });

  test("drops stale memberships so removed access expires", () => {
    const claims = toOrganizationClaims(
      [
        {
          roles: ["member"],
          syncedAt: stale,
          organization: {
            idpOrganizationId: "idp-org-1",
            name: "Omni",
            slug: "omni",
          },
        },
      ],
      now,
    );

    expect(claims).toEqual([]);
  });

  test("drops rows whose organization is missing", () => {
    const claims = toOrganizationClaims(
      [{ roles: ["member"], syncedAt: fresh, organization: null }],
      now,
    );

    expect(claims).toEqual([]);
  });

  test("defaults absent roles to an empty list rather than throwing", () => {
    const claims = toOrganizationClaims(
      [
        {
          roles: null,
          syncedAt: fresh,
          organization: {
            idpOrganizationId: "idp-org-1",
            name: null,
            slug: null,
          },
        },
      ],
      now,
    );

    expect(claims[0]?.roles).toEqual([]);
    expect(claims[0]?.name).toBe("");
  });
});

describe("shouldSync", () => {
  const now = Date.parse("2026-07-29T12:00:00.000Z");

  test("syncs when the user has not been seen", () => {
    expect(shouldSync(new Map(), "user-1", now)).toBe(true);
  });

  test("does not resync within the throttle window", () => {
    const seen = new Map([["user-1", now - 1000]]);
    expect(shouldSync(seen, "user-1", now)).toBe(false);
  });

  test("resyncs once the throttle window has passed", () => {
    const seen = new Map([["user-1", now - SYNC_THROTTLE_MS - 1]]);
    expect(shouldSync(seen, "user-1", now)).toBe(true);
  });

  test("throttles per user, not globally", () => {
    const seen = new Map([["user-1", now]]);
    expect(shouldSync(seen, "user-2", now)).toBe(true);
  });
});

const claim = (id: string, roles = ["member"]): OrganizationClaim => ({
  id,
  name: id,
  slug: id,
  type: "team",
  roles,
  teams: [],
});

/** Render a Drizzle condition, so a test can read what a delete targets */
const render = (condition: SQL) => new PgDialect().sqlToQuery(condition);

/**
 * A stub of the surface the sync writes through, recording each delete's
 * condition and each upsert
 */
const syncDb = (known: Array<{ id: string; idpOrganizationId: string }>) => {
  const calls = { upserts: [] as unknown[], deletes: [] as SQL[] };
  const db = {
    query: { organizationTable: { findMany: async () => known } },
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: () => ({
      values: (values: unknown) => {
        calls.upserts.push(values);
        return { onConflictDoUpdate: async () => undefined };
      },
    }),
    delete: () => ({
      where: async (condition: SQL) => {
        calls.deletes.push(condition);
      },
    }),
  } as unknown as Parameters<typeof syncOrganizationMemberships>[2];
  return { db, calls };
};

describe("syncOrganizationMemberships pruning", () => {
  const now = Date.parse("2026-07-29T12:00:00.000Z");
  const syncStart = new Date(now).toISOString();

  test("drops the user's workspaces the session no longer claims, keeping the rest", async () => {
    const { db, calls } = syncDb([
      { id: "org-row-a", idpOrganizationId: "idp-a" },
    ]);

    await syncOrganizationMemberships(
      "prune-user-1",
      [claim("idp-a")],
      db,
      now,
    );

    expect(calls.upserts).toHaveLength(1);
    expect(calls.deletes).toHaveLength(1);
    const { sql: text, params } = render(calls.deletes[0]!);
    expect(text).toMatch(
      /"userId" = \$1 and .*"organizationId" not in \(\$3\)/,
    );
    expect(params).toEqual(["prune-user-1", syncStart, "org-row-a"]);
  });

  test("a session claiming no workspace drops every one of the user's rows", async () => {
    const { db, calls } = syncDb([]);

    await syncOrganizationMemberships("prune-user-2", [], db, now);

    expect(calls.upserts).toHaveLength(0);
    const { sql: text, params } = render(calls.deletes[0]!);
    expect(text).not.toContain("not in");
    expect(params).toEqual(["prune-user-2", syncStart]);
  });

  test("only rows confirmed before the sync began are pruned", async () => {
    const { db, calls } = syncDb([]);

    await syncOrganizationMemberships("prune-user-5", [], db, now);

    const { sql: text, params } = render(calls.deletes[0]!);
    expect(text).toMatch(/"syncedAt" < \$2 or .*"syncedAt" is null/);
    expect(params[1]).toBe(syncStart);
  });

  test("workspaces Arbor does not know are not kept", async () => {
    const { db, calls } = syncDb([]);

    await syncOrganizationMemberships(
      "prune-user-3",
      [claim("idp-unknown")],
      db,
      now,
    );

    expect(calls.upserts).toHaveLength(0);
    expect(render(calls.deletes[0]!).params).toEqual([
      "prune-user-3",
      syncStart,
    ]);
  });

  test("a session without an organization claim prunes nothing", async () => {
    const { db, calls } = syncDb([]);

    await syncOrganizationMemberships("prune-user-4", null, db);

    expect(calls.deletes).toHaveLength(0);
    expect(calls.upserts).toHaveLength(0);
  });
});

describe("refreshMembershipsFromDirectory", () => {
  const now = Date.parse("2026-07-29T12:00:00.000Z");
  const syncStart = new Date(now).toISOString();
  const tokenUser = (id: string) => ({ id, identityProviderId: `sub-${id}` });

  test("confirms the known workspaces the directory lists, at its role, and drops the rest", async () => {
    const { db, calls } = syncDb([
      { id: "org-row-a", idpOrganizationId: "idp-a" },
    ]);

    await refreshMembershipsFromDirectory(
      tokenUser("refresh-user-1"),
      db,
      directoryListing({ "idp-a": "owner", "idp-unknown": "member" }),
      now,
    );

    expect(calls.upserts).toEqual([
      {
        userId: "refresh-user-1",
        organizationId: "org-row-a",
        roles: ["owner"],
        syncedAt: syncStart,
      },
    ]);
    const { sql: text, params } = render(calls.deletes[0]!);
    expect(text).toContain("not in");
    expect(params).toEqual(["refresh-user-1", syncStart, "org-row-a"]);
  });

  test("a user the directory lists nowhere loses every mirrored workspace", async () => {
    const { db, calls } = syncDb([]);

    await refreshMembershipsFromDirectory(
      tokenUser("refresh-user-2"),
      db,
      directoryListing({}),
      now,
    );

    expect(calls.upserts).toHaveLength(0);
    expect(render(calls.deletes[0]!).params).toEqual([
      "refresh-user-2",
      syncStart,
    ]);
  });

  test("a directory outage writes nothing, so the existing rows keep serving", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const [i, directory] of [
        {
          workspacesOf: async () => {
            throw new Error("Warden /list-objects answered 503");
          },
          rolesIn: async () => new Map(),
        },
        {
          workspacesOf: async () => ["idp-a"],
          rolesIn: async () => {
            throw new Error("Warden /check/batch answered 503");
          },
        },
      ].entries()) {
        const { db, calls } = syncDb([
          { id: "org-row-a", idpOrganizationId: "idp-a" },
        ]);

        await refreshMembershipsFromDirectory(
          tokenUser(`refresh-user-outage-${i}`),
          db,
          directory as WorkspaceDirectory,
          now,
        );

        expect(calls.deletes).toHaveLength(0);
        expect(calls.upserts).toHaveLength(0);
      }
    } finally {
      warn.mockRestore();
    }
  });

  test("without a directory nothing is looked up or written", async () => {
    const { db, calls } = syncDb([]);
    await refreshMembershipsFromDirectory(
      tokenUser("refresh-user-3"),
      db,
      null,
      now,
    );
    expect(calls.deletes).toHaveLength(0);
  });

  test("looks a user up at most once per throttle window", async () => {
    let lookups = 0;
    const counting: WorkspaceDirectory = {
      workspacesOf: async () => {
        lookups++;
        return [];
      },
      rolesIn: async () => new Map(),
    };
    const { db } = syncDb([]);
    const user = tokenUser("refresh-user-4");

    await refreshMembershipsFromDirectory(user, db, counting, now);
    await refreshMembershipsFromDirectory(user, db, counting, now + 1000);
    expect(lookups).toBe(1);

    await refreshMembershipsFromDirectory(
      user,
      db,
      counting,
      now + SYNC_THROTTLE_MS + 1,
    );
    expect(lookups).toBe(2);
  });
});

/**
 * Against a real, migrated Postgres: a member who leaves a workspace, the
 * recorded owner of its private repository included, loses GraphQL and
 * row-level-security read of it, while a current member keeps it. GraphQL
 * visibility runs the exact predicate the read plugin applies
 * (`repositoryVisibleTo`), and row-level security runs as a constrained role
 * with the caller on the session, as the GraphQL connection does. Set
 * MEMBERSHIP_TEST_DATABASE_URL to a throwaway database to run it (its tables
 * are truncated, and a NOLOGIN role is created); skipped otherwise
 */
const TEST_DATABASE_URL = process.env.MEMBERSHIP_TEST_DATABASE_URL;

/** The constrained role row-level security is checked as */
const PROBE_ROLE = "arbor_membership_probe";

describe.skipIf(!TEST_DATABASE_URL)("membership against Postgres", () => {
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  const ids = {
    repo: "",
    workspace: "",
    otherWorkspace: "",
    owner: "",
    member: "",
    leaver: "",
    idle: "",
  };
  // Each sync runs at its own instant, past the previous one's throttle
  let clock = Date.now();
  const nextSync = () => {
    clock += SYNC_THROTTLE_MS + 1;
    return clock;
  };

  const typed = <T>() => db as unknown as T;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
    db = drizzle({ client: pool, schema, casing: "snake_case" });

    await migrate(db, {
      migrationsFolder: join(import.meta.dir, "../../generated/drizzle"),
    });

    const tables = await db.execute<{ tablename: string }>(
      sql`select tablename from pg_tables where schemaname = 'public'`,
    );
    const names = tables.rows.map((row) => `"${row.tablename}"`).join(", ");
    if (names) await db.execute(sql.raw(`truncate ${names} cascade`));

    await db.execute(
      sql.raw(`do $$ begin
        if not exists (select 1 from pg_roles where rolname = '${PROBE_ROLE}') then
          create role ${PROBE_ROLE} nologin;
        end if;
      end $$`),
    );
    await db.execute(sql.raw(`grant usage on schema public to ${PROBE_ROLE}`));
    await db.execute(
      sql.raw(`grant select on all tables in schema public to ${PROBE_ROLE}`),
    );

    const [owner, member, leaver, idle] = await db
      .insert(schema.userTable)
      .values(
        ["owner", "member", "leaver", "idle"].map((name, i) => ({
          identityProviderId: `6666666${i}-6666-4666-8666-666666666666`,
          name,
          username: `membership-${name}`,
          email: `${name}@example.test`,
        })),
      )
      .returning();
    const [workspace, otherWorkspace] = await db
      .insert(schema.organizationTable)
      .values([
        { idpOrganizationId: "idp-membership-ws", slug: "membership-ws" },
        { idpOrganizationId: "idp-membership-other", slug: "membership-other" },
      ])
      .returning();
    const [repo] = await db
      .insert(schema.repositoryTable)
      .values({
        name: "site-private",
        slug: "site-private",
        visibility: "private",
        ownerId: owner!.id,
        organizationId: workspace!.id,
      })
      .returning();

    const fresh = new Date().toISOString();
    const stale = new Date(
      Date.now() - MEMBERSHIP_TTL_MS - 60_000,
    ).toISOString();
    await db.insert(schema.organizationMemberTable).values([
      {
        userId: owner!.id,
        organizationId: workspace!.id,
        roles: ["owner"],
        syncedAt: fresh,
      },
      {
        userId: member!.id,
        organizationId: workspace!.id,
        roles: ["member"],
        syncedAt: fresh,
      },
      {
        userId: leaver!.id,
        organizationId: workspace!.id,
        roles: ["member"],
        syncedAt: fresh,
      },
      {
        userId: idle!.id,
        organizationId: workspace!.id,
        roles: ["member"],
        syncedAt: stale,
      },
      // the member's row in another workspace, which no prune of this one touches
      {
        userId: member!.id,
        organizationId: otherWorkspace!.id,
        roles: ["member"],
        syncedAt: fresh,
      },
    ]);

    ids.repo = repo!.id;
    ids.workspace = workspace!.id;
    ids.otherWorkspace = otherWorkspace!.id;
    ids.owner = owner!.id;
    ids.member = member!.id;
    ids.leaver = leaver!.id;
    ids.idle = idle!.id;
  });

  afterAll(async () => {
    await pool?.end();
  });

  /** Whether the GraphQL read predicate shows the private repository */
  const graphqlReads = async (userId: string) => {
    const { text, values } = pgSql.compile(
      pgSql`select r.id from repository r where ${repositoryVisibleTo(pgSql`r`, pgSql.value(userId))}`,
    );
    const { rows } = await pool.query(text, values as unknown[]);
    return rows.some((row) => row.id === ids.repo);
  };

  /** Whether row-level security shows the private repository */
  const rlsReads = async (userId: string) => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(`set local role ${PROBE_ROLE}`);
      await client.query("select set_config('app.user_id', $1, true)", [
        userId,
      ]);
      const { rows } = await client.query("select id from repository");
      return rows.some((row) => row.id === ids.repo);
    } finally {
      await client.query("rollback");
      client.release();
    }
  };

  const reads = async (userId: string) => ({
    graphql: await graphqlReads(userId),
    rls: await rlsReads(userId),
  });
  const both = { graphql: true, rls: true };
  const neither = { graphql: false, rls: false };

  const memberRows = async (userId: string) =>
    (
      await db.query.organizationMemberTable.findMany({
        where: (table, { eq }) => eq(table.userId, userId),
        columns: { organizationId: true },
      })
    ).map((row) => row.organizationId);

  test("every member reads the private workspace repository to begin with", async () => {
    for (const userId of [ids.owner, ids.member, ids.leaver, ids.idle]) {
      expect(await reads(userId)).toEqual(both);
    }
  });

  test("the recorded owner who left loses it at their next sync; a current member keeps it", async () => {
    const syncDb = typed<Parameters<typeof syncOrganizationMemberships>[2]>();

    // the owner's session no longer claims the workspace
    await syncOrganizationMemberships(ids.owner, [], syncDb, nextSync());
    await syncOrganizationMemberships(
      ids.member,
      [claim("idp-membership-ws"), claim("idp-membership-other")],
      syncDb,
      nextSync(),
    );

    expect(await reads(ids.owner)).toEqual(neither);
    expect(await readOrganizationClaims(ids.owner, typed())).toEqual([]);
    expect(await reads(ids.member)).toEqual(both);
    expect((await memberRows(ids.member)).sort()).toEqual(
      [ids.workspace, ids.otherWorkspace].sort(),
    );
  });

  test("a member reported removed loses it at once, and a redelivery changes nothing", async () => {
    const removeDb =
      typed<Parameters<typeof removeOrganizationMembership>[0]>();
    const leaver = {
      identityProviderId: "66666662-6666-4666-8666-666666666666",
    };

    const removal = {
      idpOrganizationId: "idp-membership-ws",
      removedAt: new Date().toISOString(),
      ...leaver,
    };

    expect(await removeOrganizationMembership(removeDb, removal)).toBe(1);
    expect(await removeOrganizationMembership(removeDb, removal)).toBe(0);

    expect(await reads(ids.leaver)).toEqual(neither);
    expect(await reads(ids.member)).toEqual(both);
  });

  test("a removal that arrives after the member was added back leaves the newer membership", async () => {
    const removeDb =
      typed<Parameters<typeof removeOrganizationMembership>[0]>();
    const leaver = {
      identityProviderId: "66666662-6666-4666-8666-666666666666",
    };
    // removed a minute ago, added back since, the removal delivered only now
    const removedAt = new Date(Date.now() - 60_000).toISOString();
    await db.insert(schema.organizationMemberTable).values({
      userId: ids.leaver,
      organizationId: ids.workspace,
      roles: ["member"],
      syncedAt: new Date().toISOString(),
    });

    expect(
      await removeOrganizationMembership(removeDb, {
        idpOrganizationId: "idp-membership-ws",
        removedAt,
        ...leaver,
      }),
    ).toBe(0);
    expect(await reads(ids.leaver)).toEqual(both);
  });

  test("a replayed removal after the member rejoined deletes nothing", async () => {
    const removeDb =
      typed<Parameters<typeof removeOrganizationMembership>[0]>();
    const leaver = {
      identityProviderId: "66666662-6666-4666-8666-666666666666",
    };
    const removal = {
      idpOrganizationId: "idp-membership-ws",
      removedAt: new Date(Date.now() + 1000).toISOString(),
      ...leaver,
    };

    // delivered once: the membership confirmed before it goes
    expect(await removeOrganizationMembership(removeDb, removal)).toBe(1);
    expect(await reads(ids.leaver)).toEqual(neither);

    // the member rejoins after the removal, then the same event comes again
    await db.insert(schema.organizationMemberTable).values({
      userId: ids.leaver,
      organizationId: ids.workspace,
      roles: ["member"],
      syncedAt: new Date(Date.now() + 2000).toISOString(),
    });
    expect(await removeOrganizationMembership(removeDb, removal)).toBe(0);
    expect(await reads(ids.leaver)).toEqual(both);

    // leave the leaver out again for the tests that follow
    await removeOrganizationMembership(removeDb, {
      ...removal,
      removedAt: new Date(Date.now() + 3000).toISOString(),
    });
  });

  test("a membership nobody confirmed within the window is swept; a fresh one stays", async () => {
    expect(await sweepStaleMemberships(typed())).toBe(1);

    expect(await reads(ids.idle)).toEqual(neither);
    expect(await reads(ids.member)).toEqual(both);
  });

  test("a membership written while a sync runs survives that sync's prune", async () => {
    const [racer] = await db
      .insert(schema.userTable)
      .values({
        identityProviderId: "66666669-6666-4666-8666-666666666666",
        name: "racer",
        username: "membership-racer",
        email: "racer@example.test",
      })
      .returning();
    // a membership the racer's session no longer claims, confirmed long ago
    await db.insert(schema.organizationMemberTable).values({
      userId: racer!.id,
      organizationId: ids.otherWorkspace,
      roles: ["member"],
      syncedAt: new Date(Date.now() - 60_000).toISOString(),
    });

    let createdWorkspace = "";
    // The sync reads which claimed organizations Arbor knows (none yet), then
    // the racer's first repository creates the workspace row and records the
    // racer's membership, as createWorkspaceRepository does, before the prune
    const racingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "query") {
          return {
            ...target.query,
            organizationTable: {
              findMany: async (
                ...args: Parameters<
                  typeof target.query.organizationTable.findMany
                >
              ) => {
                const known = await target.query.organizationTable.findMany(
                  ...args,
                );
                const [workspace] = await target
                  .insert(schema.organizationTable)
                  .values({
                    idpOrganizationId: "idp-membership-race",
                    slug: "membership-race",
                  })
                  .returning();
                createdWorkspace = workspace!.id;
                await target.insert(schema.organizationMemberTable).values({
                  userId: racer!.id,
                  organizationId: workspace!.id,
                  roles: ["owner"],
                  syncedAt: new Date().toISOString(),
                });
                return known;
              },
            },
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await syncOrganizationMemberships(
      racer!.id,
      [claim("idp-membership-race", ["owner"])],
      racingDb as unknown as Parameters<typeof syncOrganizationMemberships>[2],
      Date.now(),
    );

    expect(await memberRows(racer!.id)).toEqual([createdWorkspace]);
  });

  test("a token owner who has not signed in for over a week keeps the workspace through the directory", async () => {
    const [dormant] = await db
      .insert(schema.userTable)
      .values({
        identityProviderId: "66666668-6666-4666-8666-666666666666",
        name: "dormant",
        username: "membership-dormant",
        email: "dormant@example.test",
      })
      .returning();
    // last confirmed by a session eight days ago
    await db.insert(schema.organizationMemberTable).values({
      userId: dormant!.id,
      organizationId: ids.workspace,
      roles: ["owner"],
      syncedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
    });
    expect(await readOrganizationClaims(dormant!.id, typed())).toEqual([]);

    const refreshDb =
      typed<Parameters<typeof refreshMembershipsFromDirectory>[1]>();
    const at = Date.now();
    await refreshMembershipsFromDirectory(
      dormant!,
      refreshDb,
      directoryListing({ "idp-membership-ws": "owner" }),
      at,
    );

    const claims = await readOrganizationClaims(dormant!.id, typed());
    expect(claims.map((c) => [c.id, c.roles])).toEqual([
      ["idp-membership-ws", ["owner"]],
    ]);
    expect(await reads(dormant!.id)).toEqual(both);

    // removed upstream: the next refresh drops it, event or no event
    await refreshMembershipsFromDirectory(
      dormant!,
      refreshDb,
      directoryListing({}),
      at + SYNC_THROTTLE_MS + 1,
    );
    expect(await reads(dormant!.id)).toEqual(neither);
    expect(await memberRows(dormant!.id)).toEqual([]);
  });

  test("deleting the workspace removes only its memberships", async () => {
    expect(await removeOrganizationMemberships(typed(), [ids.workspace])).toBe(
      1,
    );

    expect(await reads(ids.member)).toEqual(neither);
    expect(await memberRows(ids.member)).toEqual([ids.otherWorkspace]);
  });
});
