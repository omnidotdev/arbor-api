import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import { purgeRepositoryFromIndex } from "lib/search/indexing";
import {
  STUCK_PURGE_ATTEMPTS,
  purgeDeletedRepository,
  recordStoragePurge,
  sweepStoragePurges,
} from "./storagePurge";

/**
 * Removal records against a real Postgres (`GIT_STORAGE_TEST_DATABASE_URL`,
 * skipped when unset). Adds rows and truncates only the records
 */
const DATABASE_URL = process.env.GIT_STORAGE_TEST_DATABASE_URL;
const tasks = schema.repositoryStorageTaskTable;

describe.skipIf(!DATABASE_URL)("storage purges", () => {
  let pool: Pool;
  let db: Parameters<typeof sweepStoragePurges>[0];

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
    db = drizzle({
      client: pool,
      schema,
      casing: "snake_case",
    }) as unknown as typeof db;
    await migrate(db, {
      migrationsFolder: join(import.meta.dir, "../../generated/drizzle"),
    });
  });
  beforeEach(async () => {
    await db.delete(tasks);
  });
  afterAll(async () => {
    await pool?.end();
  });

  const liveRepository = async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const [owner] = await db
      .insert(schema.userTable)
      .values({
        identityProviderId: crypto.randomUUID(),
        name: suffix,
        username: `purge-${suffix}`,
        email: `purge-${suffix}@example.test`,
      })
      .returning();
    const id = crypto.randomUUID();
    await db.insert(schema.repositoryTable).values({
      id,
      storageKey: id,
      name: suffix,
      slug: suffix,
      // Hidden from everyone, so a read limited by a policy would miss it
      visibility: "private",
      ownerId: owner!.id,
    });
    return id;
  };

  /** Make every record look as old as this */
  const age = (interval: string) =>
    db.update(tasks).set({
      lastAttemptAt: sql`now() - ${interval}::interval`,
    });

  const records = () => db.select().from(tasks);

  test("removes the storage of a repository that is gone, once", async () => {
    const id = crypto.randomUUID();
    await recordStoragePurge(db, id);
    await recordStoragePurge(db, id);
    const purged: string[] = [];

    await purgeDeletedRepository(db, id, async (it) => void purged.push(it));
    await purgeDeletedRepository(db, id, async (it) => void purged.push(it));

    expect(purged).toEqual([id]);
    expect(await records()).toEqual([]);
  });

  test("never touches a repository that exists", async () => {
    const id = await liveRepository();
    await recordStoragePurge(db, id);
    const purged: string[] = [];
    const purge = async (it: string) => void purged.push(it);

    // Its deletion may not have gone through yet, so the record stays
    await purgeDeletedRepository(db, id, purge);
    expect(await records()).toHaveLength(1);

    // By the time the sweep gets to it, it never will
    await age("1 day");
    expect(await sweepStoragePurges(db, purge)).toBe(0);
    expect(await records()).toEqual([]);
    expect(purged).toEqual([]);
  });

  test("fails rather than guess when row security could hide the repository", async () => {
    const id = await liveRepository();
    await recordStoragePurge(db, id);
    const role = `purge_${id.slice(0, 8)}`;
    // Everything a policy reads too, so only row security stands in the way
    await db.execute(
      sql.raw(
        `create role ${role}; grant select, update, delete on all tables in schema public to ${role}`,
      ),
    );
    const limited = new Pool({
      connectionString: DATABASE_URL,
      max: 2,
      options: `-c role=${role}`,
    });
    const purged: string[] = [];
    try {
      await purgeDeletedRepository(
        drizzle({
          client: limited,
          schema,
          casing: "snake_case",
        }) as unknown as typeof db,
        id,
        async (it) => void purged.push(it),
      );
    } finally {
      await limited.end();
      await db.execute(sql.raw(`drop owned by ${role}; drop role ${role}`));
    }
    expect(purged).toEqual([]);
    expect(await records()).toMatchObject([{ repositoryId: id, attempts: 1 }]);
  });

  test("the sweep waits ten minutes, then backs off while a removal keeps failing", async () => {
    const id = crypto.randomUUID();
    await recordStoragePurge(db, id);
    let attempts = 0;
    const failing = async () => {
      attempts++;
      throw new Error("storage unavailable");
    };

    await sweepStoragePurges(db, failing);
    expect(attempts).toBe(0);
    await age("11 minutes");
    await sweepStoragePurges(db, failing);
    expect(attempts).toBe(1);
    await age("11 minutes");
    await sweepStoragePurges(db, failing);
    expect(attempts).toBe(2);
    // Twice failed: twenty minutes now
    await age("11 minutes");
    await sweepStoragePurges(db, failing);
    expect(attempts).toBe(2);
    await age("21 minutes");
    expect(await sweepStoragePurges(db, async () => {})).toBe(1);
    expect(await records()).toEqual([]);
  });

  test("a removal that keeps failing is reported without its error text", async () => {
    const id = crypto.randomUUID();
    await recordStoragePurge(db, id);
    await db.update(tasks).set({ attempts: STUCK_PURGE_ATTEMPTS - 1 });
    await age("1 day");
    const lines: string[] = [];
    const original = console.error;
    console.error = (line: string) => lines.push(line);
    try {
      await sweepStoragePurges(db, async () => {
        throw new Error("secret detail");
      });
    } finally {
      console.error = original;
    }
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      type: "storage_task_stuck",
      repositoryId: id,
      attempts: STUCK_PURGE_ATTEMPTS,
    });
    expect(lines[0]).not.toContain("secret detail");
  });

  test("search entries that cannot be removed are retried until they are", async () => {
    const id = crypto.randomUUID();
    await recordStoragePurge(db, id);
    // Search as it answers: first down, then only for pull requests, then up
    const removed: [string, unknown][] = [];
    let failing: string[] = ["arbor_repositories", "arbor_issues"];
    const remove = async (index: string, what: unknown) => {
      if (failing.includes(index)) throw new Error("search unavailable");
      removed.push([index, what]);
    };
    const purgeSearch = (it: string) =>
      purgeRepositoryFromIndex(it, {
        deleteDocuments: remove,
        index: (name) => ({ deleteDocuments: (what) => remove(name, what) }),
      });
    const storage = async () => {};

    await purgeDeletedRepository(db, id, storage, purgeSearch);
    expect(await records()).toMatchObject([{ repositoryId: id, attempts: 1 }]);

    failing = ["arbor_issues"];
    await age("1 day");
    expect(await sweepStoragePurges(db, storage, purgeSearch)).toBe(0);
    expect(await records()).toMatchObject([{ repositoryId: id, attempts: 2 }]);

    failing = [];
    removed.length = 0;
    await age("1 day");
    expect(await sweepStoragePurges(db, storage, purgeSearch)).toBe(1);
    expect(removed).toEqual([
      ["arbor_repositories", [id]],
      ["arbor_issues", { filter: `repo_id = "${id}"` }],
    ]);
    expect(await records()).toEqual([]);
  });

  test("two sweeps at once never work on the same record", async () => {
    const [mine, theirs] = [crypto.randomUUID(), crypto.randomUUID()];
    await recordStoragePurge(db, mine);
    await recordStoragePurge(db, theirs);
    await age("1 day");
    const purged: string[] = [];

    // Another replica is claiming one of them right now
    await db.transaction(async (tx) => {
      await tx
        .select()
        .from(tasks)
        .where(eq(tasks.repositoryId, theirs))
        .for("update");
      await Promise.race([
        sweepStoragePurges(db, async (it) => void purged.push(it)),
        Bun.sleep(2_000),
      ]);
      expect(purged).toEqual([mine]);
    });
  });
});
