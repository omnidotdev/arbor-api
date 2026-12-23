import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { PgSimplifyInflectionPreset } from "@graphile/simplify-inflection";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { makeSchema } from "postgraphile";
import { createWithPgClient, makePgService } from "postgraphile/adaptors/pg";
import { grafast } from "postgraphile/grafast";
import { PostGraphileAmberPreset } from "postgraphile/presets/amber";

import * as dbSchema from "lib/db/schema";
import NoNodeIdMutationsPlugin from "./NoNodeIdMutations.plugin";
import OrganizationPlugin from "./Organization.plugin";
import SmartTagPlugin from "./SmartTag.plugin";

import type { GraphQLSchema } from "graphql";

/**
 * The organization mutations end to end: GraphQL in, the plugin's plan wiring
 * (row id, patch, db from context), the decision, and what lands in Postgres.
 * Warden is not configured in tests, so the decision falls back to the
 * caller's session claims; lib/authz/organizationChange.test.ts covers the
 * Warden questions themselves. Set ORGANIZATION_AUTHZ_TEST_DATABASE_URL to a
 * throwaway database to run it (rows are added, never truncated); skipped
 * otherwise
 */
const TEST_DATABASE_URL = process.env.ORGANIZATION_AUTHZ_TEST_DATABASE_URL;

const UPDATE = `
  mutation Update($rowId: UUID!, $patch: OrganizationPatch!) {
    updateOrganization(input: { rowId: $rowId, patch: $patch }) {
      organization { rowId name }
    }
  }
`;

const DELETE = `
  mutation Delete($rowId: UUID!) {
    deleteOrganization(input: { rowId: $rowId }) {
      organization { rowId }
    }
  }
`;

type Role = "owner" | "admin" | "member";

describe.skipIf(!TEST_DATABASE_URL)(
  "organization mutations through GraphQL",
  () => {
    let pool: Pool;
    let db: ReturnType<typeof drizzle<typeof dbSchema>>;
    let schema: GraphQLSchema;
    let withPgClient: ReturnType<typeof createWithPgClient>;

    beforeAll(async () => {
      pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 4 });
      db = drizzle({ client: pool, schema: dbSchema, casing: "snake_case" });

      await migrate(db, {
        migrationsFolder: join(
          import.meta.dir,
          "../../../../generated/drizzle",
        ),
      });

      ({ schema } = await makeSchema({
        extends: [PostGraphileAmberPreset, PgSimplifyInflectionPreset],
        // SmartTagPlugin as in production: it keeps the deletion marker out of
        // the patch
        plugins: [NoNodeIdMutationsPlugin, OrganizationPlugin, SmartTagPlugin],
        pgServices: [makePgService({ pool })],
      }));
      withPgClient = createWithPgClient({ pool });
    }, 60_000);

    afterAll(async () => {
      await pool?.end();
    });

    /** A fresh workspace's organization row */
    const freshOrganization = async () => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const [organization] = await db
        .insert(dbSchema.organizationTable)
        .values({
          idpOrganizationId: `idp-org-${suffix}`,
          slug: `org-authz-${suffix}`,
          name: "Before",
        })
        .returning();
      return organization!;
    };

    /** Run a mutation as a caller holding `role` in the workspace, or none */
    const as = (
      idpOrganizationId: string,
      role: Role | null,
      source: string,
      variableValues: Record<string, unknown>,
    ) =>
      grafast({
        schema,
        source,
        variableValues,
        contextValue: {
          withPgClient,
          pgSettings: null,
          db,
          authzCache: new Map(),
          observer: {
            id: crypto.randomUUID(),
            identityProviderId: `gk-${crypto.randomUUID()}`,
          },
          organizations: [
            { id: "idp-org-elsewhere", roles: ["owner"], teams: [] },
            ...(role
              ? [{ id: idpOrganizationId, roles: [role], teams: [] }]
              : []),
          ],
        },
      }) as Promise<{
        data?: Record<string, unknown> | null;
        errors?: ReadonlyArray<{ message: string }>;
      }>;

    const reload = (rowId: string) =>
      db.query.organizationTable.findFirst({
        where: eq(dbSchema.organizationTable.id, rowId),
      });

    test("an admin renames the workspace's organization", async () => {
      const organization = await freshOrganization();

      const result = await as(organization.idpOrganizationId, "admin", UPDATE, {
        rowId: organization.id,
        patch: { name: "After" },
      });

      expect(result.errors).toBeUndefined();
      expect((await reload(organization.id))?.name).toBe("After");
    });

    test("a member, and an owner of another workspace, cannot rename it", async () => {
      const organization = await freshOrganization();

      for (const role of ["member", null] as const) {
        const result = await as(organization.idpOrganizationId, role, UPDATE, {
          rowId: organization.id,
          patch: { name: "After" },
        });

        expect(result.errors?.[0]?.message).toBe("Unauthorized");
      }
      expect((await reload(organization.id))?.name).toBe("Before");
    });

    test("an admin cannot delete it, outright or by setting the deletion marker", async () => {
      // the marker is not in the patch at all, so an update cannot set it
      const organization = await freshOrganization();

      const softDelete = await as(
        organization.idpOrganizationId,
        "admin",
        UPDATE,
        {
          rowId: organization.id,
          patch: { deletedAt: "2026-12-14T00:00:00Z" },
        },
      );
      const hardDelete = await as(
        organization.idpOrganizationId,
        "admin",
        DELETE,
        {
          rowId: organization.id,
        },
      );

      expect(softDelete.errors?.[0]?.message).toContain("deletedAt");
      expect(hardDelete.errors?.[0]?.message).toBe("Unauthorized");
      expect(await reload(organization.id)).toMatchObject({ deletedAt: null });
    });

    test("an owner deletes it", async () => {
      const organization = await freshOrganization();

      const result = await as(organization.idpOrganizationId, "owner", DELETE, {
        rowId: organization.id,
      });

      expect(result.errors).toBeUndefined();
      expect(await reload(organization.id)).toBeUndefined();
    });

    test("a deleted organization cannot be changed, even by its owner", async () => {
      const organization = await freshOrganization();
      await db
        .update(dbSchema.organizationTable)
        .set({ deletedAt: new Date() })
        .where(eq(dbSchema.organizationTable.id, organization.id));

      const result = await as(organization.idpOrganizationId, "owner", UPDATE, {
        rowId: organization.id,
        patch: { name: "After" },
      });

      expect(result.errors?.[0]?.message).toBe("Unauthorized");
      expect(await reload(organization.id)).toMatchObject({ name: "Before" });
      expect((await reload(organization.id))?.deletedAt).not.toBeNull();
    });
  },
);
