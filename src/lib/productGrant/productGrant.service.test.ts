import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { errors } from "jose";
import { Pool } from "pg";

import { resolveProductMember } from "lib/auth/memberToken";
import * as schema from "lib/db/schema";
import { canReadRepository } from "lib/git/gitAccess";
import {
  grantRepositoryToProduct,
  productEligibleRepositories,
  repositoryProductGrants,
  revokeProductRepositoryGrant,
  setProductGrantLanding,
} from "./productGrant.service";
import {
  emitProductGrantsRevokedOnMove,
  revokeProductGrantsOnMove,
} from "./revokeOnMove";

import type { OrganizationClaim } from "@omnidotdev/providers";
import type { ResolvedUser } from "lib/auth/resolveUserFromToken";
import type { TokenScope } from "lib/auth/tokenScope";
import type { dbPool } from "lib/db/db";
import type { SelectUser } from "lib/db/schema";

const HALCYON_SUB = "02ee38fc-a0c9-4804-b931-535e72bee6fb";
const KEYSTONE_SUB = "17362f35-7ff9-44e3-9fd3-99ed4adf36d9";

const UNCONFINED: TokenScope = { permission: "read", repositories: null };

const claim = (id: string, roles: string[]): OrganizationClaim => ({
  id,
  name: id,
  slug: id,
  type: "team",
  roles,
  teams: [],
});

describe("product grants refuse before reaching the database", () => {
  const db = {} as typeof dbPool;
  const halcyon = { id: "h", identityProviderId: HALCYON_SUB };

  test("a caller that is no grantable product", async () => {
    for (const observer of [
      null,
      { id: "k", identityProviderId: KEYSTONE_SUB },
      { id: "u", identityProviderId: "someone" },
    ]) {
      expect(
        (
          await grantRepositoryToProduct({
            observer,
            scope: UNCONFINED,
            memberToken: "t",
            repositoryId: "r",
            db,
          })
        ).error,
      ).toBe("Unauthorized");
    }
  });

  test("a product presenting a confined or bound token", async () => {
    for (const scope of [
      {
        permission: "write",
        repositories: [
          { repositoryId: "r", refPatterns: null, pathPatterns: null },
        ],
      },
      { permission: "read", repositories: null, boundOrganizationId: "o" },
    ] satisfies TokenScope[]) {
      expect(
        (
          await grantRepositoryToProduct({
            observer: halcyon,
            scope,
            memberToken: "t",
            repositoryId: "r",
            db,
          })
        ).error,
      ).toBe("Unauthorized");
    }
  });

  test("no member token", async () => {
    expect(
      (
        await grantRepositoryToProduct({
          observer: halcyon,
          scope: UNCONFINED,
          memberToken: null,
          repositoryId: "r",
          db,
        })
      ).error,
    ).toBe("A member token is required");
  });

  test("a member token issued to another audience", async () => {
    const resolveMember = mock(async () => ({}) as ResolvedUser);
    const result = await grantRepositoryToProduct({
      observer: halcyon,
      scope: UNCONFINED,
      memberToken: "a.b.c",
      repositoryId: "r",
      db,
      resolveMember: (observer, token) =>
        resolveProductMember(observer, token, {
          verifyAudience: async () => {
            throw new errors.JWTClaimValidationFailed(
              'unexpected "aud" claim value',
              {},
            );
          },
          resolveMember,
        }),
    });

    expect(result.error).toBe("Unauthorized");
    expect(resolveMember).not.toHaveBeenCalled();
  });
});

/**
 * Against a real, migrated Postgres: grants, landing, revoke, the access they
 * confer, and the repository read policy. Set PRODUCT_GRANT_TEST_DATABASE_URL
 * to a throwaway database to run it (its tables are truncated); skipped
 * otherwise
 */
const TEST_DATABASE_URL = process.env.PRODUCT_GRANT_TEST_DATABASE_URL;

describe.skipIf(!TEST_DATABASE_URL)("product grants against Postgres", () => {
  let pool: Pool;
  let db: typeof dbPool;
  const users = {} as Record<
    "halcyon" | "admin" | "member" | "outsider" | "collab",
    SelectUser
  >;
  const repos = {} as Record<
    "site" | "docs" | "other" | "personal",
    { id: string; ownerId: string; organizationId: string | null }
  >;

  const events: Array<{ type: string; organizationId: string }> = [];
  const emit = async (event: { type: string; organizationId: string }) => {
    events.push(event);
  };

  const memberOf = (
    user: SelectUser,
    organizations: OrganizationClaim[],
  ): ResolvedUser => ({
    user,
    organizations,
    scope: { permission: "write", repositories: null },
    claimsSource: "identity",
  });

  const asProduct = (member: ResolvedUser) => ({
    observer: users.halcyon,
    scope: UNCONFINED,
    memberToken: "member-token",
    db,
    resolveMember: async () => member,
  });

  let admin: ResolvedUser;
  let plainMember: ResolvedUser;
  let outsider: ResolvedUser;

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

    const inserted = await db
      .insert(schema.userTable)
      .values(
        (["halcyon", "admin", "member", "outsider", "collab"] as const).map(
          (name) => ({
            identityProviderId:
              name === "halcyon" ? HALCYON_SUB : crypto.randomUUID(),
            name,
            username: name,
            email: `${name}@example.test`,
          }),
        ),
      )
      .returning();
    for (const row of inserted) users[row.username as keyof typeof users] = row;

    const [acme, other] = await db
      .insert(schema.organizationTable)
      .values([
        { idpOrganizationId: "idp-acme", slug: "acme" },
        { idpOrganizationId: "idp-other", slug: "other" },
      ])
      .returning();

    const repoRows = await db
      .insert(schema.repositoryTable)
      .values([
        {
          name: "site",
          slug: "site",
          visibility: "private",
          ownerId: users.collab.id,
          organizationId: acme!.id,
        },
        {
          name: "docs",
          slug: "docs",
          visibility: "private",
          ownerId: users.collab.id,
          organizationId: acme!.id,
        },
        {
          name: "other",
          slug: "other",
          visibility: "private",
          ownerId: users.outsider.id,
          organizationId: other!.id,
        },
        {
          name: "personal",
          slug: "personal",
          visibility: "private",
          ownerId: users.admin.id,
          organizationId: null,
        },
      ])
      .returning();
    for (const row of repoRows)
      repos[row.slug as keyof typeof repos] = {
        id: row.id,
        ownerId: row.ownerId,
        organizationId: row.organizationId,
      };

    // A plain member of acme who is an admin collaborator on docs only
    await db.insert(schema.repositoryCollaboratorTable).values({
      repositoryId: repos.docs.id,
      userId: users.member.id,
      permission: "admin",
    });

    admin = memberOf(users.admin, [claim("idp-acme", ["admin"])]);
    plainMember = memberOf(users.member, [claim("idp-acme", ["member"])]);
    outsider = memberOf(users.outsider, [claim("idp-other", ["owner"])]);
  });

  afterAll(async () => {
    await pool?.end();
  });

  /** Repository slugs a user sees under the read policy, as a constrained role */
  let visibleTo: (userId: string) => Promise<string[]> = async () => [];
  const visibleToProduct = () => visibleTo(users.halcyon.id);

  const summary = (repo: (typeof repos)["site"]) => ({
    ...repo,
    visibility: "private" as const,
  });

  test("a member who does not administer the repository is refused", async () => {
    const result = await grantRepositoryToProduct({
      ...asProduct(plainMember),
      repositoryId: repos.site.id,
      emit,
    });
    expect(result).toEqual({ grant: null, error: "Repository not found" });
  });

  test("another workspace's repository is refused", async () => {
    expect(
      (
        await grantRepositoryToProduct({
          ...asProduct(admin),
          repositoryId: repos.other.id,
          emit,
        })
      ).error,
    ).toBe("Repository not found");
    // its own owner cannot grant it through an acme token either
    expect(
      (
        await grantRepositoryToProduct({
          ...asProduct(outsider),
          repositoryId: repos.site.id,
          emit,
        })
      ).error,
    ).toBe("Repository not found");
  });

  test("a personal repository is refused", async () => {
    expect(
      (
        await grantRepositoryToProduct({
          ...asProduct(admin),
          repositoryId: repos.personal.id,
          emit,
        })
      ).error,
    ).toBe("Repository not found");
  });

  test("a workspace admin grants a repository, idempotently", async () => {
    events.length = 0;
    expect(
      await canReadRepository(users.halcyon, summary(repos.site), db),
    ).toBe(false);

    const first = await grantRepositoryToProduct({
      ...asProduct(admin),
      repositoryId: repos.site.id,
      emit,
    });
    expect(first.error).toBeNull();
    expect(first.grant).toMatchObject({
      repositoryId: repos.site.id,
      productName: "Halcyon",
      productUsername: "halcyon",
      refPatterns: ["refs/heads/halcyon/**"],
      landWhenChecksPass: false,
      grantedByUsername: "admin",
      revokedAt: null,
    });

    const second = await grantRepositoryToProduct({
      ...asProduct(admin),
      repositoryId: repos.site.id,
      emit,
    });
    expect(second.grant?.rowId).toBe(first.grant!.rowId);
    expect(events.map((e) => e.type)).toEqual(["arbor.product_grant.created"]);
    expect(events[0]?.organizationId).toBe("idp-acme");

    expect(
      await canReadRepository(users.halcyon, summary(repos.site), db),
    ).toBe(true);
  });

  test("an admin collaborator may grant the repository they administer", async () => {
    const result = await grantRepositoryToProduct({
      ...asProduct(plainMember),
      repositoryId: repos.docs.id,
      emit,
    });
    expect(result.error).toBeNull();
  });

  test("eligible repositories are the ones the member administers, marked when granted", async () => {
    const forAdmin = await productEligibleRepositories({
      ...asProduct(admin),
      idpOrganizationId: "idp-acme",
    });
    expect(forAdmin.error).toBeNull();
    expect(
      forAdmin.repositories.map((r) => [r.slug, r.granted, r.defaultBranch]),
    ).toEqual([
      ["docs", true, "master"],
      ["site", true, "master"],
    ]);

    const forMember = await productEligibleRepositories({
      ...asProduct(plainMember),
      idpOrganizationId: "idp-acme",
    });
    expect(forMember.repositories.map((r) => r.slug)).toEqual(["docs"]);

    // a workspace the member is not in
    expect(
      (
        await productEligibleRepositories({
          ...asProduct(admin),
          idpOrganizationId: "idp-other",
        })
      ).error,
    ).toBe("Unauthorized");
  });

  test("landing is set only by a repository administrator in a signed-in session", async () => {
    const [grant] = await repositoryProductGrants({
      observer: users.admin,
      organizations: [claim("idp-acme", ["admin"])],
      repositoryId: repos.site.id,
      db,
    });
    const asAdmin = {
      observer: users.admin,
      scope: { permission: "write", repositories: null } as TokenScope,
      claimsSource: "identity" as const,
      organizations: [claim("idp-acme", ["admin"])],
      repositoryId: repos.site.id,
      grantId: grant!.rowId,
      enabled: true,
      db,
    };

    // the product itself, even relaying an administrator's token
    expect(
      (
        await setProductGrantLanding({
          ...asAdmin,
          observer: users.halcyon,
          scope: UNCONFINED,
        })
      ).error,
    ).toBe("Unauthorized");
    // the administrator, but on a personal access token
    expect(
      (await setProductGrantLanding({ ...asAdmin, claimsSource: "mirror" }))
        .error,
    ).toBe("Unauthorized");
    // the administrator, on a token confined to the repository
    expect(
      (
        await setProductGrantLanding({
          ...asAdmin,
          scope: {
            permission: "write",
            repositories: [
              {
                repositoryId: repos.site.id,
                refPatterns: null,
                pathPatterns: null,
              },
            ],
          },
        })
      ).error,
    ).toBe("Unauthorized");
    // a member who does not administer the repository
    expect(
      (
        await setProductGrantLanding({
          ...asAdmin,
          observer: users.member,
          organizations: [claim("idp-acme", ["member"])],
        })
      ).error,
    ).toBe("Repository not found");
    // a grant on another repository
    expect(
      (
        await setProductGrantLanding({
          ...asAdmin,
          grantId: crypto.randomUUID(),
        })
      ).error,
    ).toBe("This repository is not connected");

    const on = await setProductGrantLanding(asAdmin);
    expect(on.grant?.landWhenChecksPass).toBe(true);
    const off = await setProductGrantLanding({ ...asAdmin, enabled: false });
    expect(off.grant?.landWhenChecksPass).toBe(false);
  });

  test("the repository's administrators see its connected products; nobody else does", async () => {
    const seen = await repositoryProductGrants({
      observer: users.admin,
      organizations: [claim("idp-acme", ["admin"])],
      repositoryId: repos.site.id,
      db,
    });
    expect(seen.map((g) => g.productName)).toEqual(["Halcyon"]);

    expect(
      await repositoryProductGrants({
        observer: users.member,
        organizations: [claim("idp-acme", ["member"])],
        repositoryId: repos.site.id,
        db,
      }),
    ).toEqual([]);
  });

  test("the repository read policy admits the product while its grant is active", async () => {
    // RLS binds only a role that is neither superuser nor table owner
    await db.execute(sql`do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'product_grant_rls_test')
      then create role product_grant_rls_test nologin; end if; end $$`);
    await db.execute(
      sql`grant select on all tables in schema public to product_grant_rls_test`,
    );

    visibleTo = async (userId: string) => {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query("set local role product_grant_rls_test");
        await client.query("select set_config('app.user_id', $1, true)", [
          userId,
        ]);
        const { rows } = await client.query<{ slug: string }>(
          "select slug from repository order by slug",
        );
        return rows.map((row) => row.slug);
      } finally {
        await client.query("rollback");
        client.release();
      }
    };

    expect(await visibleTo(users.halcyon.id)).toEqual(["docs", "site"]);
    // the same private repositories stay hidden from a user without a grant
    expect(await visibleTo(users.outsider.id)).toEqual([]);
  });

  test("a non-administrator cannot revoke; an administrator can, by grant", async () => {
    const [grant] = await repositoryProductGrants({
      observer: users.admin,
      organizations: [claim("idp-acme", ["admin"])],
      repositoryId: repos.docs.id,
      db,
    });

    expect(
      (
        await revokeProductRepositoryGrant({
          observer: users.outsider,
          scope: { permission: "write", repositories: null },
          organizations: [claim("idp-other", ["owner"])],
          repositoryId: repos.docs.id,
          grantId: grant!.rowId,
          db,
          emit,
        })
      ).error,
    ).toBe("Repository not found");

    const revoked = await revokeProductRepositoryGrant({
      observer: users.admin,
      scope: { permission: "write", repositories: null },
      organizations: [claim("idp-acme", ["admin"])],
      repositoryId: repos.docs.id,
      grantId: grant!.rowId,
      db,
      emit,
    });
    expect(revoked.grant?.revokedAt).not.toBeNull();
  });

  test("the product revokes its own grant, and a revoked grant reads nothing", async () => {
    events.length = 0;
    const revoked = await revokeProductRepositoryGrant({
      observer: users.halcyon,
      scope: UNCONFINED,
      organizations: [],
      repositoryId: repos.site.id,
      db,
      emit,
    });
    expect(revoked.grant?.revokedAt).not.toBeNull();
    expect(revoked.grant?.landWhenChecksPass).toBe(false);
    expect(events.map((e) => e.type)).toEqual(["arbor.product_grant.revoked"]);

    // idempotent: a second revoke changes nothing and emits nothing
    await revokeProductRepositoryGrant({
      observer: users.halcyon,
      scope: UNCONFINED,
      organizations: [],
      repositoryId: repos.site.id,
      db,
      emit,
    });
    expect(events).toHaveLength(1);

    expect(
      await canReadRepository(users.halcyon, summary(repos.site), db),
    ).toBe(false);
    expect(await visibleToProduct()).toEqual([]);
    expect(
      await repositoryProductGrants({
        observer: users.admin,
        organizations: [claim("idp-acme", ["admin"])],
        repositoryId: repos.site.id,
        db,
      }),
    ).toEqual([]);
  });

  test("moving a repository to another workspace revokes its active grants", async () => {
    const granted = await grantRepositoryToProduct({
      ...asProduct(admin),
      repositoryId: repos.docs.id,
      emit,
    });
    expect(granted.grant?.revokedAt).toBeNull();

    const revoked = await revokeProductGrantsOnMove(db, repos.docs.id);
    expect(revoked.map((grant) => grant.id)).toEqual([granted.grant!.rowId]);
    expect(
      await canReadRepository(users.halcyon, summary(repos.docs), db),
    ).toBe(false);

    // nothing left to revoke a second time
    expect(await revokeProductGrantsOnMove(db, repos.docs.id)).toEqual([]);

    const moved: Array<{ type: string; data: Record<string, unknown> }> = [];
    emitProductGrantsRevokedOnMove(
      revoked,
      {
        repositoryId: repos.docs.id,
        sourceOrganizationId: "org-acme",
        movedById: users.admin.id,
      },
      async (event) => {
        moved.push(event as never);
      },
    );
    expect(moved).toEqual([
      expect.objectContaining({
        type: "arbor.product_grant.revoked",
        data: expect.objectContaining({
          grantId: granted.grant!.rowId,
          reason: "repository-moved",
        }),
      }),
    ]);
  });

  test("granting again reactivates the grant with landing off", async () => {
    const regranted = await grantRepositoryToProduct({
      ...asProduct(admin),
      repositoryId: repos.site.id,
      emit,
    });
    expect(regranted.grant).toMatchObject({
      revokedAt: null,
      landWhenChecksPass: false,
    });
    expect(
      await canReadRepository(users.halcyon, summary(repos.site), db),
    ).toBe(true);
  });
});
