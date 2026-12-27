import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { join } from "node:path";

import { PgSimplifyInflectionPreset } from "@graphile/simplify-inflection";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { makeSchema } from "postgraphile";
import { createWithPgClient, makePgService } from "postgraphile/adaptors/pg";
import { grafast } from "postgraphile/grafast";
import { PostGraphileAmberPreset } from "postgraphile/presets/amber";

import * as dbSchema from "lib/db/schema";

import type { GraphQLSchema } from "graphql";
import type { SelectRepository, SelectUser } from "lib/db/schema";

/**
 * `arbor.verification_check.reported` from the GraphQL check mutations, end to
 * end: the guard, the write, and the event read back from Postgres. Set
 * CHECK_EVENTS_TEST_DATABASE_URL to a throwaway database to run it (rows are
 * added, never truncated); skipped otherwise
 */
const TEST_DATABASE_URL = process.env.CHECK_EVENTS_TEST_DATABASE_URL;

const emitted: Record<string, unknown>[] = [];

// Bun module mocks are process-wide, so the stub keeps the real exports
const realProviders: typeof import("lib/providers") = await import(
  `../../../providers/index.ts?real=${"checkEvents"}`
);
mock.module("lib/providers", () => ({
  ...realProviders,
  default: {
    emit: async (event: Record<string, unknown>) => {
      emitted.push(event);
    },
  },
  billing: {},
}));

const { default: NoNodeIdMutationsPlugin } = await import(
  "../authorization/NoNodeIdMutations.plugin"
);
const { default: StackPlugin } = await import("../authorization/Stack.plugin");
const { default: VerificationCheckEventsPlugin } = await import(
  "./VerificationCheckEvents.plugin"
);

const CREATE = `
  mutation Create($changeId: UUID!, $status: String!) {
    createVerificationCheck(
      input: { verificationCheck: { changeId: $changeId, name: "build", status: $status } }
    ) {
      verificationCheck { rowId }
    }
  }
`;

const COMMIT = "c".repeat(40);

const UPDATE = `
  mutation Update($rowId: UUID!, $status: String!) {
    updateVerificationCheck(input: { rowId: $rowId, patch: { status: $status, commitSha: "${COMMIT}" } }) {
      verificationCheck { rowId status }
    }
  }
`;

describe.skipIf(!TEST_DATABASE_URL)(
  "verification check events through GraphQL",
  () => {
    let pool: Pool;
    let db: ReturnType<typeof drizzle<typeof dbSchema>>;
    let schema: GraphQLSchema;
    let withPgClient: ReturnType<typeof createWithPgClient>;
    let owner: SelectUser;
    let outsider: SelectUser;
    let repository: SelectRepository;
    let changeId: string;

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
        plugins: [
          NoNodeIdMutationsPlugin,
          StackPlugin,
          VerificationCheckEventsPlugin,
        ],
        pgServices: [makePgService({ pool })],
      }));
      withPgClient = createWithPgClient({ pool });

      const suffix = crypto.randomUUID().slice(0, 8);
      [owner, outsider] = (await db
        .insert(dbSchema.userTable)
        .values(
          ["owner", "outsider"].map((name) => ({
            identityProviderId: crypto.randomUUID(),
            name,
            username: `${name}-${suffix}`,
            email: `${name}-${suffix}@example.test`,
          })),
        )
        .returning()) as [SelectUser, SelectUser];
      [repository] = (await db
        .insert(dbSchema.repositoryTable)
        .values({
          name: "site",
          slug: `site-${suffix}`,
          visibility: "private",
          ownerId: owner!.id,
        })
        .returning()) as [SelectRepository];
      const [stack] = await db
        .insert(dbSchema.stackTable)
        .values({
          repositoryId: repository.id,
          authorId: owner!.id,
          title: "Fix",
        })
        .returning();
      const [change] = await db
        .insert(dbSchema.changeTable)
        .values({
          stackId: stack!.id,
          repositoryId: repository.id,
          title: "Fix",
        })
        .returning();
      changeId = change!.id;
    }, 60_000);

    afterAll(async () => {
      await pool?.end();
    });

    beforeEach(() => {
      emitted.length = 0;
    });

    const as = (
      observer: { id: string; identityProviderId: string },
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
          observer,
          organizations: [],
        },
      }) as Promise<{
        data?: Record<string, any> | null;
        errors?: ReadonlyArray<{ message: string }>;
      }>;

    /** Let the fire-and-forget emit settle */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

    test("creating and updating a check each emit the stored outcome", async () => {
      const created = await as(owner, CREATE, { changeId, status: "running" });
      expect(created.errors).toBeUndefined();
      const rowId = created.data?.createVerificationCheck.verificationCheck
        .rowId as string;
      await settle();

      expect(emitted).toEqual([
        {
          type: "arbor.verification_check.reported",
          data: {
            checkId: rowId,
            changeId,
            repositoryId: repository.id,
            name: "build",
            status: "running",
            required: true,
            commitSha: null,
          },
          organizationId: repository.ownerId,
          subject: changeId,
        },
      ]);

      const updated = await as(owner, UPDATE, { rowId, status: "passed" });
      expect(updated.errors).toBeUndefined();
      await settle();

      expect(emitted).toHaveLength(2);
      // the commit a check names over GraphQL travels with its event
      expect(emitted[1]?.data as object).toMatchObject({
        checkId: rowId,
        status: "passed",
        commitSha: COMMIT,
      });
    });

    test("a refused write emits nothing", async () => {
      const refused = await as(outsider, CREATE, {
        changeId,
        status: "passed",
      });
      expect(refused.errors?.length).toBeGreaterThan(0);
      await settle();

      expect(emitted).toHaveLength(0);
    });
  },
);
