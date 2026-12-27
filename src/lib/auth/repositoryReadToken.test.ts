import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import { resolveUserFromPat } from "lib/auth/personalAccessToken";
import { UNRESTRICTED_SCOPE } from "lib/auth/tokenScope";
import * as schema from "lib/db/schema";
import { canReadRepository } from "lib/git/gitAccess";
import {
  READ_TOKEN_TTL_SECONDS,
  clampReadTokenTtl,
  mintRepositoryReadToken,
  startRepositoryReadTokenSweep,
  sweepExpiredRepositoryReadTokens,
} from "./repositoryReadToken";

import type { createPersonalAccessTokenRecord } from "lib/auth/personalAccessToken";
import type { RepositorySummary } from "lib/git/gitAccess";
import type {
  MintRepositoryReadTokenArgs,
  ReadTokenMinter,
} from "./repositoryReadToken";

/** Fractal's token minter, presenting its own unconfined read token */
const minter: ReadTokenMinter = {
  user: {
    id: "token-minter-row",
    identityProviderId: "5284986e-0655-4897-b2a3-20795589ed93",
  },
  scope: { permission: "read", repositories: null },
};

/** A private repository in the workspace whose organization row is org-row-1 */
const siteRepository: RepositorySummary = {
  id: "repo-1",
  visibility: "private",
  ownerId: "publisher-1",
  organizationId: "org-row-1",
};

type CreateArgs = Parameters<typeof createPersonalAccessTokenRecord>[0];

/**
 * Run a mint against an in-memory repository and organization. Returns the
 * result and the arguments token creation was called with, if it was
 */
const runMint = async (
  overrides: Partial<MintRepositoryReadTokenArgs> = {},
  fixture: {
    repository?: RepositorySummary | null;
    organization?: { idpOrganizationId: string; deletedAt: string | null };
  } = {},
) => {
  const created: CreateArgs[] = [];
  const resolvedPaths: string[] = [];
  const db = {
    query: {
      organizationTable: {
        findFirst: async () =>
          fixture.organization ?? {
            idpOrganizationId: "idp-workspace-1",
            deletedAt: null,
          },
      },
    },
  } as unknown as NonNullable<MintRepositoryReadTokenArgs["db"]>;

  const result = await mintRepositoryReadToken({
    caller: minter,
    owner: "publisher",
    repo: "site-demo.git",
    organizationId: "idp-workspace-1",
    ttlSeconds: 3600,
    db,
    resolveRepository: async (owner, repo) => {
      resolvedPaths.push(`${owner}/${repo}`);
      return fixture.repository === undefined
        ? siteRepository
        : fixture.repository;
    },
    create: (async (args: CreateArgs) => {
      created.push(args);
      return {
        rowId: "pat-minted",
        name: args.name,
        tokenPrefix: "arbor_pat_abcd",
        expiresAt: "2026-12-15 05:00:00.123+00",
        createdAt: "2026-12-15 04:00:00.123+00",
        permission: "read",
        token: "arbor_pat_minted",
      };
    }) as typeof createPersonalAccessTokenRecord,
    ...overrides,
  });

  return { result, created, resolvedPaths };
};

describe("mintRepositoryReadToken", () => {
  test("mints a read token for one repository, bound to its workspace", async () => {
    const { result, created, resolvedPaths } = await runMint();

    expect(result).toEqual({
      token: "arbor_pat_minted",
      expiresAt: "2026-12-15T05:00:00.123Z",
      error: null,
    });
    // a trailing .git on the clone path is ignored
    expect(resolvedPaths).toEqual(["publisher/site-demo"]);
    expect(created).toHaveLength(1);
    const [args] = created;
    expect(args?.observer).toEqual({ id: "token-minter-row" });
    expect(args?.permission).toBe("read");
    expect(args?.repositoryIds).toEqual(["repo-1"]);
    expect(args?.expiresInSeconds).toBe(3600);
    // bound to the organization row, the id the repository carries
    expect(args?.boundOrganizationId).toBe("org-row-1");
    // the minter's own scope travels, so a confined caller is refused there too
    expect(args?.callerScope).toBe(minter.scope);
  });

  test("mints for a public repository under the same rules", async () => {
    const { result } = await runMint(
      {},
      { repository: { ...siteRepository, visibility: "public" } },
    );
    expect(result.error).toBeNull();
  });

  test("clamps the lifetime instead of refusing it", async () => {
    const short = await runMint({ ttlSeconds: 5 });
    expect(short.created[0]?.expiresInSeconds).toBe(READ_TOKEN_TTL_SECONDS.min);

    const long = await runMint({ ttlSeconds: 10 * 86_400 });
    expect(long.created[0]?.expiresInSeconds).toBe(READ_TOKEN_TTL_SECONDS.max);
  });

  describe("refuses with UNAUTHENTICATED", () => {
    const cases: Array<[string, ReadTokenMinter | null]> = [
      ["no caller", null],
      [
        // its token was the clone credential every project namespace held
        "the retired shared build reader",
        {
          user: {
            id: "fractal-builds-row",
            identityProviderId: "a62c31cb-2e76-4c3e-b1de-3766669398fd",
          },
          scope: UNRESTRICTED_SCOPE,
        },
      ],
      [
        "a service user without the flag",
        {
          user: {
            id: "keystone-row",
            identityProviderId: "17362f35-7ff9-44e3-9fd3-99ed4adf36d9",
          },
          scope: UNRESTRICTED_SCOPE,
        },
      ],
      [
        "an ordinary user",
        {
          user: { id: "someone", identityProviderId: "idp-someone" },
          scope: UNRESTRICTED_SCOPE,
        },
      ],
      [
        "the minter presenting a confined token",
        {
          user: minter.user,
          scope: {
            permission: "read",
            repositories: [
              { repositoryId: "repo-1", refPatterns: null, pathPatterns: null },
            ],
          },
        },
      ],
      [
        "the minter presenting a minted token",
        {
          user: minter.user,
          scope: {
            permission: "read",
            repositories: [
              { repositoryId: "repo-1", refPatterns: null, pathPatterns: null },
            ],
            boundOrganizationId: "org-row-1",
          },
        },
      ],
    ];

    for (const [label, caller] of cases) {
      test(label, async () => {
        const { result, created, resolvedPaths } = await runMint({ caller });
        expect(result.error?.code).toBe("UNAUTHENTICATED");
        // nothing about the repository is looked up for such a caller
        expect(resolvedPaths).toEqual([]);
        expect(created).toEqual([]);
      });
    }
  });

  describe("refuses with BAD_USER_INPUT", () => {
    const cases: Array<[string, Partial<MintRepositoryReadTokenArgs>]> = [
      ["a missing workspace id", { organizationId: undefined }],
      ["a blank workspace id", { organizationId: "  " }],
      ["a workspace id that is not a string", { organizationId: 42 }],
      ["an absurdly long workspace id", { organizationId: "x".repeat(300) }],
      ["a missing lifetime", { ttlSeconds: undefined }],
      ["a non-numeric lifetime", { ttlSeconds: "an hour" }],
      ["a lifetime that is not finite", { ttlSeconds: Number.NaN }],
    ];

    for (const [label, overrides] of cases) {
      test(label, async () => {
        const { result, created } = await runMint(overrides);
        expect(result.error?.code).toBe("BAD_USER_INPUT");
        expect(created).toEqual([]);
      });
    }
  });

  describe("refuses every repository it may not mint for with the same NOT_FOUND", () => {
    const cases: Array<[string, Parameters<typeof runMint>[1], string]> = [
      [
        "a missing repository",
        { repository: null },
        "no repository at this path",
      ],
      [
        "a personal repository",
        { repository: { ...siteRepository, organizationId: null } },
        "personal repository",
      ],
      [
        "a repository in another workspace",
        {
          organization: {
            idpOrganizationId: "idp-other-workspace",
            deletedAt: null,
          },
        },
        "repository is in another workspace",
      ],
      [
        "a repository in a deleted workspace",
        {
          organization: {
            idpOrganizationId: "idp-workspace-1",
            deletedAt: new Date().toISOString(),
          },
        },
        "workspace deleted",
      ],
    ];

    for (const [label, fixture, reason] of cases) {
      test(label, async () => {
        const { result, created } = await runMint({}, fixture);
        // the caller sees one refusal; only the log tells them apart
        expect(result.error).toEqual({
          code: "NOT_FOUND",
          message: "Repository not found",
          reason,
        });
        expect(created).toEqual([]);
      });
    }
  });
});

describe("clampReadTokenTtl", () => {
  test("keeps an in-range number, flooring fractions", () => {
    expect(clampReadTokenTtl(3600)).toBe(3600);
    expect(clampReadTokenTtl(3600.9)).toBe(3600);
  });

  test("accepts a numeric string", () => {
    expect(clampReadTokenTtl("900")).toBe(900);
  });

  test("clamps to the bounds", () => {
    expect(clampReadTokenTtl(0)).toBe(300);
    expect(clampReadTokenTtl(-5)).toBe(300);
    expect(clampReadTokenTtl(86_400)).toBe(21_600);
  });

  test("refuses a missing or non-numeric value", () => {
    for (const value of [undefined, null, "", "1h", "-60", {}, [], true]) {
      expect(clampReadTokenTtl(value)).toBeNull();
    }
  });
});

describe("sweepExpiredRepositoryReadTokens", () => {
  test("deletes and counts expired minted tokens", async () => {
    let deleteCalls = 0;
    let filtered = false;
    const db = {
      delete: () => {
        deleteCalls++;
        return {
          where: (condition: unknown) => {
            filtered = condition !== undefined;
            return {
              returning: async () => [{ id: "pat-1" }, { id: "pat-2" }],
            };
          },
        };
      },
    } as unknown as Parameters<typeof sweepExpiredRepositoryReadTokens>[0];

    expect(await sweepExpiredRepositoryReadTokens(db)).toBe(2);
    expect(deleteCalls).toBe(1);
    // never an unfiltered delete of the whole table
    expect(filtered).toBe(true);
  });
});

describe("startRepositoryReadTokenSweep", () => {
  test("sweeps at once and survives a failed pass", async () => {
    let calls = 0;
    const stop = startRepositoryReadTokenSweep(async () => {
      calls++;
      throw new Error("database unreachable");
    }, 60_000);

    // let the first pass and its rejection settle
    await new Promise((resolve) => setTimeout(resolve, 0));
    stop();

    expect(calls).toBe(1);
  });
});

/**
 * Against a real, migrated Postgres: the mint, the binding re-checked on use,
 * and the sweep, through the real queries. Set READ_TOKEN_TEST_DATABASE_URL to
 * a throwaway database to run it (its tables are truncated); skipped otherwise
 */
const TEST_DATABASE_URL = process.env.READ_TOKEN_TEST_DATABASE_URL;

describe.skipIf(!TEST_DATABASE_URL)("read tokens against Postgres", () => {
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  const ids = { minter: "", repo: "", workspace: "", otherWorkspace: "" };
  let caller: ReadTokenMinter;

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

    const [minterRow, publisher] = await db
      .insert(schema.userTable)
      .values([
        {
          identityProviderId: minter.user.identityProviderId,
          name: "Fractal Token Minter",
          username: "fractal-token-minter",
          email: "fractal-token-minter@example.test",
        },
        {
          identityProviderId: "55555555-5555-4555-8555-555555555555",
          name: "Publisher",
          username: "publisher",
          email: "publisher@example.test",
        },
      ])
      .returning();
    const [workspace, otherWorkspace] = await db
      .insert(schema.organizationTable)
      .values([
        { idpOrganizationId: "idp-workspace-1", slug: "acme" },
        { idpOrganizationId: "idp-workspace-2", slug: "other" },
      ])
      .returning();
    const [repo] = await db
      .insert(schema.repositoryTable)
      .values({
        name: "site-demo",
        slug: "site-demo",
        visibility: "private",
        ownerId: publisher!.id,
        organizationId: workspace!.id,
      })
      .returning();

    ids.minter = minterRow!.id;
    ids.repo = repo!.id;
    ids.workspace = workspace!.id;
    ids.otherWorkspace = otherWorkspace!.id;
    caller = {
      user: minterRow!,
      scope: { permission: "read", repositories: null },
    };
  });

  afterAll(async () => {
    await pool?.end();
  });

  const typedDb = () =>
    db as unknown as NonNullable<MintRepositoryReadTokenArgs["db"]>;

  const mint = (organizationId = "idp-workspace-1") =>
    mintRepositoryReadToken({
      caller,
      owner: "publisher",
      repo: "site-demo.git",
      organizationId,
      ttlSeconds: 3600,
      db: typedDb(),
    });

  test("mints a token that reads the private repository, and only it", async () => {
    const result = await mint();
    expect(result.error).toBeNull();
    expect(
      Math.abs(
        new Date(result.expiresAt!).getTime() - (Date.now() + 3_600_000),
      ),
    ).toBeLessThan(10_000);

    // only the hash is stored, never the token
    const stored = await db.query.personalAccessTokenTable.findFirst({
      where: (table, { eq: eqOp }) =>
        eqOp(table.boundOrganizationId, ids.workspace),
    });
    expect(JSON.stringify(stored)).not.toContain(result.token!);
    expect(stored?.permission).toBe("read");

    const resolved = await resolveUserFromPat(result.token!, typedDb());
    expect(resolved?.user.id).toBe(ids.minter);
    expect(resolved?.scope.boundOrganizationId).toBe(ids.workspace);
    expect(resolved?.claimsSource).toBe("mirror");

    const summary = {
      id: ids.repo,
      visibility: "private" as const,
      ownerId: "publisher",
      organizationId: ids.workspace,
    };
    expect(
      await canReadRepository(
        resolved!.user,
        summary,
        typedDb(),
        resolved!.scope,
      ),
    ).toBe(true);
    // the minter on its own reads nothing private here
    expect(await canReadRepository(resolved!.user, summary, typedDb())).toBe(
      false,
    );
  });

  test("refuses another workspace and a missing repository", async () => {
    expect((await mint("idp-workspace-2")).error?.code).toBe("NOT_FOUND");
    const missing = await mintRepositoryReadToken({
      caller,
      owner: "publisher",
      repo: "no-such-repo",
      organizationId: "idp-workspace-1",
      ttlSeconds: 3600,
      db: typedDb(),
    });
    expect(missing.error?.code).toBe("NOT_FOUND");
  });

  test("a minted token cannot mint", async () => {
    const result = await mint();
    const resolved = await resolveUserFromPat(result.token!, typedDb());
    const again = await mintRepositoryReadToken({
      caller: { user: resolved!.user, scope: resolved!.scope },
      owner: "publisher",
      repo: "site-demo",
      organizationId: "idp-workspace-1",
      ttlSeconds: 3600,
      db: typedDb(),
    });
    expect(again.error?.code).toBe("UNAUTHENTICATED");
  });

  test("moving the repository to another workspace kills its tokens at once", async () => {
    const result = await mint();
    expect(await resolveUserFromPat(result.token!, typedDb())).not.toBeNull();

    await db
      .update(schema.repositoryTable)
      .set({ organizationId: ids.otherWorkspace })
      .where(eq(schema.repositoryTable.id, ids.repo));

    try {
      expect(await resolveUserFromPat(result.token!, typedDb())).toBeNull();
    } finally {
      await db
        .update(schema.repositoryTable)
        .set({ organizationId: ids.workspace })
        .where(eq(schema.repositoryTable.id, ids.repo));
    }
  });

  test("the sweep deletes expired minted tokens and nothing else", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const [userToken] = await db
      .insert(schema.personalAccessTokenTable)
      .values({
        userId: ids.minter,
        name: "expired user token",
        tokenHash: "user-token-hash",
        tokenPrefix: "arbor_pat_user",
        expiresAt: past,
      })
      .returning();
    const live = await mint();
    expect(live.error).toBeNull();
    await db.insert(schema.personalAccessTokenTable).values({
      userId: ids.minter,
      name: "expired build read",
      tokenHash: "expired-minted-hash",
      tokenPrefix: "arbor_pat_old",
      permission: "read",
      expiresAt: past,
      boundOrganizationId: ids.workspace,
    });

    expect(await sweepExpiredRepositoryReadTokens(typedDb())).toBe(1);

    const remaining = await db.query.personalAccessTokenTable.findMany({
      columns: { tokenHash: true, id: true },
    });
    const hashes = remaining.map((row) => row.tokenHash);
    expect(hashes).not.toContain("expired-minted-hash");
    // an expired token a person made stays, for them to see and delete
    expect(remaining.map((row) => row.id)).toContain(userToken!.id);
    // live minted tokens stay too
    expect(await resolveUserFromPat(live.token!, typedDb())).not.toBeNull();
  });
});
