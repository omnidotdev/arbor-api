import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import {
  createPersonalAccessTokenRecord,
  resolveUserFromPat,
} from "lib/auth/personalAccessToken";
import {
  scopeAllowsPath,
  scopeAllowsRef,
  scopeAllowsRepository,
  scopeBoundsForRepository,
} from "lib/auth/tokenScope";
import * as schema from "lib/db/schema";
import { canReadRepository, canWriteRepository } from "lib/git/gitAccess";
import { evaluateReceivePack } from "lib/git/receivePackGuard";
import {
  grantRepositoryToProduct,
  revokeProductRepositoryGrant,
} from "./productGrant.service";
import {
  PRODUCT_JOB_PATH_PATTERNS,
  PRODUCT_TOKEN_TTL_SECONDS,
  mintProductRepositoryToken,
  sweepExpiredProductTokens,
} from "./productToken";
import { revokeProductGrantsOnMove } from "./revokeOnMove";

import type { ResolvedUser } from "lib/auth/resolveUserFromToken";
import type { TokenScope } from "lib/auth/tokenScope";
import type { dbPool } from "lib/db/db";
import type { SelectUser } from "lib/db/schema";

const HALCYON_SUB = "02ee38fc-a0c9-4804-b931-535e72bee6fb";
const KEYSTONE_SUB = "17362f35-7ff9-44e3-9fd3-99ed4adf36d9";
const UNCONFINED: TokenScope = { permission: "read", repositories: null };

describe("mintProductRepositoryToken refuses before reaching the database", () => {
  const db = {} as typeof dbPool;
  const halcyon = { id: "h", identityProviderId: HALCYON_SUB };

  test("a caller that is not a grantable product presenting its own token", async () => {
    const cases: Array<
      [{ id: string; identityProviderId: string } | null, TokenScope]
    > = [
      [null, UNCONFINED],
      [{ id: "k", identityProviderId: KEYSTONE_SUB }, UNCONFINED],
      // a job token never mints another
      [
        halcyon,
        {
          permission: "write",
          repositories: [
            {
              repositoryId: "r",
              refPatterns: ["refs/heads/halcyon/**"],
              pathPatterns: null,
            },
          ],
        },
      ],
    ];
    for (const [observer, scope] of cases) {
      expect(
        (
          await mintProductRepositoryToken({
            observer,
            scope,
            repositoryId: "r",
            permission: "write",
            db,
          })
        ).error,
      ).toBe("Unauthorized");
    }
  });

  test("a permission other than read or write", async () => {
    expect(
      (
        await mintProductRepositoryToken({
          observer: halcyon,
          scope: UNCONFINED,
          repositoryId: "r",
          permission: "admin",
          db,
        })
      ).error,
    ).toBe("Invalid permission");
  });
});

/**
 * Against a real, migrated Postgres. Set PRODUCT_GRANT_TEST_DATABASE_URL to a
 * throwaway database to run it (its tables are truncated); skipped otherwise
 */
const TEST_DATABASE_URL = process.env.PRODUCT_GRANT_TEST_DATABASE_URL;

describe.skipIf(!TEST_DATABASE_URL)(
  "product job tokens against Postgres",
  () => {
    let pool: Pool;
    let db: typeof dbPool;
    let halcyon: SelectUser;
    let admin: SelectUser;
    const repos = {} as Record<
      "site" | "docs" | "other",
      {
        id: string;
        ownerId: string;
        organizationId: string | null;
        visibility: "private";
      }
    >;

    const noRefresh = async () => {};
    const resolve = (token: string) =>
      resolveUserFromPat(token, db as never, noRefresh);

    const mint = (
      repositoryId: string,
      permission: "read" | "write",
      scope: TokenScope = UNCONFINED,
    ) =>
      mintProductRepositoryToken({
        observer: halcyon,
        scope,
        repositoryId,
        permission,
        db,
      });

    beforeAll(async () => {
      pool = new Pool({ connectionString: TEST_DATABASE_URL });
      db = drizzle({
        client: pool,
        schema,
        casing: "snake_case",
      }) as unknown as typeof dbPool;

      await migrate(db as never, {
        migrationsFolder: join(import.meta.dir, "../../generated/drizzle"),
      });
      const tables = await db.execute<{ tablename: string }>(
        sql`select tablename from pg_tables where schemaname = 'public'`,
      );
      const names = tables.rows.map((row) => `"${row.tablename}"`).join(", ");
      if (names) await db.execute(sql.raw(`truncate ${names} cascade`));

      [halcyon, admin] = (await db
        .insert(schema.userTable)
        .values([
          {
            identityProviderId: HALCYON_SUB,
            name: "Halcyon",
            username: "halcyon",
            email: "halcyon@example.test",
          },
          {
            identityProviderId: crypto.randomUUID(),
            name: "admin",
            username: "admin",
            email: "admin@example.test",
          },
        ])
        .returning()) as [SelectUser, SelectUser];

      const [acme] = await db
        .insert(schema.organizationTable)
        .values({ idpOrganizationId: "idp-acme", slug: "acme" })
        .returning();
      const rows = await db
        .insert(schema.repositoryTable)
        .values(
          (["site", "docs", "other"] as const).map((slug) => ({
            name: slug,
            slug,
            visibility: "private" as const,
            ownerId: admin.id,
            organizationId: acme!.id,
          })),
        )
        .returning();
      for (const row of rows)
        repos[row.slug as keyof typeof repos] = {
          id: row.id,
          ownerId: row.ownerId,
          organizationId: row.organizationId,
          visibility: "private",
        };

      // An admin grants Halcyon site and docs, not other
      const member: ResolvedUser = {
        user: admin,
        organizations: [
          {
            id: "idp-acme",
            name: "acme",
            slug: "acme",
            type: "team",
            roles: ["admin"],
            teams: [],
          },
        ],
        scope: { permission: "write", repositories: null },
        claimsSource: "identity",
      };
      for (const repo of [repos.site, repos.docs]) {
        const granted = await grantRepositoryToProduct({
          observer: halcyon,
          scope: UNCONFINED,
          memberToken: "member-token",
          repositoryId: repo.id,
          db,
          resolveMember: async () => member,
          emit: async () => {},
        });
        expect(granted.error).toBeNull();
      }
    });

    afterAll(async () => {
      await pool?.end();
    });

    test("no grant, no token", async () => {
      expect((await mint(repos.other.id, "write")).error).toBe(
        "Repository not found",
      );
    });

    test("a write token is confined to its repository and the grant's refs", async () => {
      const minted = await mint(repos.site.id, "write");
      expect(minted.error).toBeNull();
      expect(minted.refPatterns).toEqual(["refs/heads/halcyon/**"]);
      const lifetime = new Date(minted.expiresAt!).getTime() - Date.now();
      expect(lifetime).toBeGreaterThan((PRODUCT_TOKEN_TTL_SECONDS - 60) * 1000);
      expect(lifetime).toBeLessThanOrEqual(PRODUCT_TOKEN_TTL_SECONDS * 1000);

      const resolved = await resolve(minted.token!);
      expect(resolved?.user.id).toBe(halcyon.id);
      const scope = resolved!.scope;
      expect(scope).toEqual({
        permission: "write",
        repositories: [
          {
            repositoryId: repos.site.id,
            refPatterns: ["refs/heads/halcyon/**"],
            pathPatterns: PRODUCT_JOB_PATH_PATTERNS,
          },
        ],
      });

      // push: these are the bounds git.routes injects into the pre-receive hook
      expect(scopeBoundsForRepository(scope, repos.site.id)).toEqual({
        refPatterns: ["refs/heads/halcyon/**"],
        pathPatterns: PRODUCT_JOB_PATH_PATTERNS,
      });

      // the MCP ref gate (gateRefWrite): write access, then the ref itself
      expect(
        await canWriteRepository(resolved!.user, repos.site, db, scope),
      ).toBe(true);
      expect(
        scopeAllowsRef(
          scope,
          repos.site.id,
          "refs/heads/halcyon/site/abcd1234",
        ),
      ).toBe(true);
      expect(scopeAllowsRef(scope, repos.site.id, "refs/heads/master")).toBe(
        false,
      );
    });

    test("a write token cannot change CI, ownership or build configuration", async () => {
      const minted = await mint(repos.site.id, "write");
      const scope = (await resolve(minted.token!))!.scope;

      for (const path of [
        "index.html",
        "src/app.css",
        "public/.well-known/security.txt",
      ])
        expect([path, scopeAllowsPath(scope, repos.site.id, path)]).toEqual([
          path,
          true,
        ]);
      for (const path of [
        ".ci/deploy.yml",
        ".gitlab-ci.yml",
        ".env",
        "CODEOWNERS",
        "docs/CODEOWNERS",
        "fractal.yaml",
        "apps/web/fractal.yml",
      ])
        expect([path, scopeAllowsPath(scope, repos.site.id, path)]).toEqual([
          path,
          false,
        ]);

      // the same bounds refuse the push that carries such a path
      const bounds = scopeBoundsForRepository(scope, repos.site.id)!;
      expect(
        evaluateReceivePack(bounds, [
          {
            oldOid: "0".repeat(40),
            newOid: "1".repeat(40),
            ref: "refs/heads/halcyon/site/fix",
            changedPaths: ["index.html", ".ci/deploy.yml"],
          },
        ]),
      ).toEqual([
        {
          ref: "refs/heads/halcyon/site/fix",
          reason: "path .ci/deploy.yml is outside this token's scope",
        },
      ]);
      expect(
        evaluateReceivePack(bounds, [
          {
            oldOid: "0".repeat(40),
            newOid: "1".repeat(40),
            ref: "refs/heads/halcyon/site/fix",
            changedPaths: ["index.html"],
          },
        ]),
      ).toEqual([]);
    });

    test("a token for one repository cannot touch another, even a granted one", async () => {
      const minted = await mint(repos.site.id, "write");
      const resolved = await resolve(minted.token!);
      const scope = resolved!.scope;

      expect(scopeAllowsRepository(scope, repos.docs.id)).toBe(false);
      expect(
        await canWriteRepository(resolved!.user, repos.docs, db, scope),
      ).toBe(false);
      expect(scopeAllowsRef(scope, repos.docs.id, "refs/heads/halcyon/x")).toBe(
        false,
      );
    });

    test("a read token reads its repository and writes nothing", async () => {
      const minted = await mint(repos.docs.id, "read");
      const resolved = await resolve(minted.token!);

      expect(resolved?.scope.permission).toBe("read");
      expect(
        await canReadRepository(
          resolved!.user,
          repos.docs,
          db,
          resolved!.scope,
        ),
      ).toBe(true);
      expect(
        await canWriteRepository(
          resolved!.user,
          repos.docs,
          db,
          resolved!.scope,
        ),
      ).toBe(false);
    });

    test("a job token cannot mint another", async () => {
      const minted = await mint(repos.site.id, "write");
      const resolved = await resolve(minted.token!);
      expect((await mint(repos.site.id, "write", resolved!.scope)).error).toBe(
        "Unauthorized",
      );
    });

    test("an expired token is refused and swept; the product's own token stays", async () => {
      const own = await createPersonalAccessTokenRecord({
        observer: { id: halcyon.id },
        name: "halcyon-forge",
        permission: "read",
        db,
      });
      const minted = await mint(repos.site.id, "write");
      expect(await resolve(minted.token!)).not.toBeNull();

      // every job token minted so far lapses
      await db
        .update(schema.personalAccessTokenTable)
        .set({ expiresAt: new Date(Date.now() - 1000).toISOString() })
        .where(
          sql`${schema.personalAccessTokenTable.expiresAt} is not null and ${schema.personalAccessTokenTable.userId} = ${halcyon.id}`,
        );
      expect(await resolve(minted.token!)).toBeNull();

      expect(await sweepExpiredProductTokens(db)).toBeGreaterThan(0);
      const left = await db
        .select({ id: schema.personalAccessTokenTable.id })
        .from(schema.personalAccessTokenTable)
        .where(eq(schema.personalAccessTokenTable.userId, halcyon.id));
      expect(left.map((row) => row.id)).toEqual([own.rowId]);
    });

    test("revoking the grant deletes its live job tokens", async () => {
      const minted = await mint(repos.site.id, "write");
      expect(await resolve(minted.token!)).not.toBeNull();

      await revokeProductRepositoryGrant({
        observer: halcyon,
        scope: UNCONFINED,
        organizations: [],
        repositoryId: repos.site.id,
        db,
        emit: async () => {},
      });

      expect(await resolve(minted.token!)).toBeNull();
      expect((await mint(repos.site.id, "write")).error).toBe(
        "Repository not found",
      );
    });

    test("moving the repository to another workspace deletes its live job tokens", async () => {
      const minted = await mint(repos.docs.id, "write");
      expect(await resolve(minted.token!)).not.toBeNull();

      await db.transaction(async (tx) => {
        expect(await revokeProductGrantsOnMove(tx, repos.docs.id)).toHaveLength(
          1,
        );
      });

      expect(await resolve(minted.token!)).toBeNull();
      expect((await mint(repos.docs.id, "write")).error).toBe(
        "Repository not found",
      );
    });
  },
);
