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

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";

import type { SelectUser } from "lib/db/schema";

/**
 * `stackService.mergeChange` with an expected commit, against a real, migrated
 * Postgres: the comparison runs under a row lock on the change, so its commit
 * cannot move while the change lands. Git is stubbed at its module. Set
 * EXPECTED_COMMIT_TEST_DATABASE_URL to a throwaway database to run it (rows
 * are added, never truncated); skipped otherwise
 */
const TEST_DATABASE_URL = process.env.EXPECTED_COMMIT_TEST_DATABASE_URL;

const COMMIT = "c".repeat(40);
const OTHER_COMMIT = "d".repeat(40);

const pool = TEST_DATABASE_URL
  ? new Pool({ connectionString: TEST_DATABASE_URL, max: 4 })
  : null;
const db = pool
  ? drizzle({ client: pool, schema, casing: "snake_case" })
  : null;

const merges: unknown[][] = [];
// held open by a test to keep the landing in flight
let landingGate: Promise<void> | null = null;

// Bun module mocks are process-wide, so the stubs keep the real exports
const realGit: typeof import("lib/git") = {
  ...(await import(`../git/index.ts?real=${"expectedCommit"}`)),
};
const realProviders: typeof import("lib/providers") = await import(
  `../providers/index.ts?real=${"expectedCommit"}`
);

mock.module("lib/git", () => ({
  ...realGit,
  storageKeyFor: async () => ({ owner: "acme", name: "repo" }),
  repositoryService: { exists: async () => true },
  gitService: {
    resolveRef: async () => "a".repeat(40),
    mergeChangeIntoBranch: async (...args: unknown[]) => {
      merges.push(args);
      await landingGate;
      return { sha: args[2] as string, refusal: null };
    },
  },
}));

// Bun module mocks are process-wide and outlive this file, so put the real
// exports back for the files that run after it. They are copied before any
// mock, since a mock also rewrites an already loaded module's live exports
afterAll(() => {
  mock.module("lib/git", () => realGit);
});

mock.module("lib/providers", () => ({
  ...realProviders,
  default: { emit: async () => {} },
}));

mock.module("lib/db/db", () => ({ dbPool: db }));

const { stackService }: typeof import("./stack.service") = await import(
  `./stack.service.ts?real=${"expectedCommit"}`
);

describe.skipIf(!TEST_DATABASE_URL)(
  "mergeChange with an expected commit against Postgres",
  () => {
    let owner: SelectUser;
    let repositoryId: string;

    const openChange = async (commitSha = COMMIT) => {
      if (!db) throw new Error("no database");
      const [stack] = await db
        .insert(schema.stackTable)
        .values({ repositoryId, authorId: owner.id, title: "Fix" })
        .returning();
      const [change] = await db
        .insert(schema.changeTable)
        .values({
          stackId: stack!.id,
          repositoryId,
          title: "Fix",
          commitSha,
          headBranch: "halcyon/site/fix",
        })
        .returning();
      return change!;
    };

    const statusOf = async (changeId: string) => {
      if (!db) throw new Error("no database");
      const [row] = await db
        .select({ status: schema.changeTable.status })
        .from(schema.changeTable)
        .where(eq(schema.changeTable.id, changeId));
      return row?.status;
    };

    beforeAll(async () => {
      if (!db) return;
      await migrate(db, {
        migrationsFolder: join(import.meta.dir, "../../generated/drizzle"),
      });

      const suffix = crypto.randomUUID().slice(0, 8);
      [owner] = (await db
        .insert(schema.userTable)
        .values({
          identityProviderId: crypto.randomUUID(),
          name: "owner",
          username: `owner-${suffix}`,
          email: `owner-${suffix}@example.test`,
        })
        .returning()) as [SelectUser];
      const [repository] = await db
        .insert(schema.repositoryTable)
        .values({
          name: "site",
          slug: `site-${suffix}`,
          visibility: "private",
          ownerId: owner.id,
        })
        .returning();
      repositoryId = repository!.id;
    }, 60_000);

    afterAll(async () => {
      await pool?.end();
    });

    beforeEach(() => {
      merges.length = 0;
      landingGate = null;
    });

    test("lands when the change is still on the expected commit", async () => {
      const change = await openChange();

      expect(
        await stackService.mergeChange(change.id, owner.id, {
          expectedCommitSha: COMMIT,
        }),
      ).toMatchObject({ ok: true, recordedTargetOid: COMMIT });
      expect(merges).toHaveLength(1);
      expect(await statusOf(change.id)).toBe("merged");
    });

    test("refuses as head-moved and lands nothing when the commit differs", async () => {
      const change = await openChange(OTHER_COMMIT);

      expect(
        await stackService.mergeChange(change.id, owner.id, {
          expectedCommitSha: COMMIT,
        }),
      ).toEqual({ ok: false, reason: "head-moved" });
      expect(merges).toHaveLength(0);
      expect(await statusOf(change.id)).toBe("open");
    });

    test("without one, lands the change's commit as before", async () => {
      const change = await openChange(OTHER_COMMIT);

      expect(await stackService.mergeChange(change.id, owner.id)).toMatchObject(
        { ok: true, recordedTargetOid: OTHER_COMMIT },
      );
      expect(await statusOf(change.id)).toBe("merged");
    });

    test("the change's commit cannot move while it lands", async () => {
      if (!pool) throw new Error("no database");
      const change = await openChange();

      let release = () => {};
      landingGate = new Promise((resolve) => {
        release = resolve;
      });
      const landing = stackService.mergeChange(change.id, owner.id, {
        expectedCommitSha: COMMIT,
      });
      while (merges.length === 0) await Bun.sleep(10);

      // Moving the commit mid-landing waits on the row lock and gives up
      const mover = await pool.connect();
      try {
        await mover.query("begin");
        await mover.query("set local lock_timeout = '200ms'");
        const moved = await mover
          .query("update change set commit_sha = $1 where id = $2", [
            OTHER_COMMIT,
            change.id,
          ])
          .then(() => "moved")
          .catch((err: { code?: string }) => err.code);
        await mover.query("rollback");
        expect(moved).toBe("55P03");
      } finally {
        mover.release();
      }

      release();
      expect(await landing).toMatchObject({ ok: true });
      expect(await statusOf(change.id)).toBe("merged");
    });

    test("a granted landing honors it", async () => {
      if (!db) throw new Error("no database");
      const change = await openChange(OTHER_COMMIT);
      await db.insert(schema.verificationCheckTable).values({
        changeId: change.id,
        name: "build",
        status: "passed",
        required: true,
        commitSha: OTHER_COMMIT,
      });

      expect(
        await stackService.mergeChange(change.id, owner.id, {
          granted: { productUserId: owner.id, recheck: async () => null },
          expectedCommitSha: COMMIT,
        }),
      ).toEqual({ ok: false, reason: "head-moved" });
      expect(merges).toHaveLength(0);
      expect(await statusOf(change.id)).toBe("open");

      expect(
        await stackService.mergeChange(change.id, owner.id, {
          granted: { productUserId: owner.id, recheck: async () => null },
          expectedCommitSha: OTHER_COMMIT,
        }),
      ).toMatchObject({ ok: true, recordedTargetOid: OTHER_COMMIT });
      expect(await statusOf(change.id)).toBe("merged");
    });
  },
);
