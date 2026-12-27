import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  deletedIdentityContractMismatches,
  deletedIdentityHash,
  lockIdentity,
} from "@omnidotdev/providers/deleted-identity";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import { resolveUserFromToken } from "lib/auth/resolveUserFromToken";
import { seedServiceUsers } from "lib/auth/serviceUserSeed";
import * as schema from "lib/db/schema";
import { deleteUserByIdentity } from "./deletion";
import { createIdpWebhook } from "./webhooks";

import type { ServiceUserDef } from "lib/auth/serviceUsers";
import type { Database } from "./deletionTransaction";

/**
 * Deleted accounts stay deleted, against a real Postgres: once `user.deleted`
 * arrives, no path that creates a user brings the account back, whichever side
 * of a race commits first. Runs with `deletion.integration.test.ts`, against
 * the same throwaway `IDP_DELETION_TEST_DATABASE_URL` (skipped when unset)
 */
const DATABASE_URL = process.env.IDP_DELETION_TEST_DATABASE_URL;
const SECRET = "deleted-identity-test-secret";

const pool = DATABASE_URL
  ? new Pool({ connectionString: DATABASE_URL, max: 6 })
  : null;
const db = (pool
  ? drizzle({ client: pool, schema, casing: "snake_case" })
  : null) as unknown as Database;

/** Present a token that is still valid for the account, as at any entry point */
const signIn = (identity: string, handle = `u-${identity}`) =>
  resolveUserFromToken(`token-${randomUUID()}`, db, (async () => ({
    sub: identity,
    email: `${identity}@example.com`,
    preferred_username: handle,
  })) as unknown as Parameters<typeof resolveUserFromToken>[2]);

/** Deliver `user.deleted` through the webhook, signed unless told otherwise */
const deliver = async (userId: unknown, signature?: string) => {
  const body = JSON.stringify({ eventType: "user.deleted", userId });
  const refuse = async () => {
    throw new Error("not expected");
  };
  const response = await createIdpWebhook({
    secret: SECRET,
    onOrganizationDeleted: refuse,
    onMemberRemoved: refuse,
    onUserDeleted: (id) => deleteUserByIdentity(db, id),
  }).handle(
    new Request("http://localhost/idp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-idp-event": "user.deleted",
        "x-idp-signature":
          signature ?? createHmac("sha256", SECRET).update(body).digest("hex"),
      },
      body,
    }),
  );
  return response.status;
};

const usersOf = (identity: string) =>
  db
    .select()
    .from(schema.userTable)
    .where(eq(schema.userTable.identityProviderId, identity));

const recordsOf = (identity: string) =>
  db
    .select()
    .from(schema.deletedIdentityTable)
    .where(
      eq(
        schema.deletedIdentityTable.identityHash,
        deletedIdentityHash(identity),
      ),
    );

/** Wait until a statement is blocked on a lock of this type */
const waitForBlocked = async (locktype: "advisory" | "transactionid") => {
  for (let tries = 0; tries < 200; tries++) {
    const { rows } = await db.execute(
      sql`select 1 from pg_locks where not granted and locktype = ${locktype}`,
    );
    if (rows.length > 0) return;
    await Bun.sleep(10);
  }
  throw new Error(`nothing waited for a ${locktype} lock`);
};

/** Run `work` in a transaction that stays open until `commit` is called */
const holdOpen = async (work: (tx: Database) => Promise<unknown>) => {
  let commit = () => {};
  const held = new Promise<void>((resolve) => {
    commit = resolve;
  });
  let done: Promise<unknown> = Promise.resolve();
  await new Promise<void>((ready, fail) => {
    done = db
      .transaction(async (tx) => {
        await work(tx as unknown as Database);
        ready();
        await held;
      })
      .catch(fail);
  });
  return {
    commit: async () => {
      commit();
      await done;
    },
  };
};

test("the table matches the contract of the shared guard, and stays out of the API", () => {
  expect(
    deletedIdentityContractMismatches(schema.deletedIdentityTable),
  ).toEqual([]);
  expect(
    readFileSync("src/generated/graphql/schema.graphql", "utf8"),
  ).not.toMatch(/deleted_?identit/i);
});

describe.skipIf(!DATABASE_URL)("a deleted account", () => {
  beforeAll(async () => {
    await migrate(db as never, { migrationsFolder: "src/generated/drizzle" });
  });
  afterAll(async () => {
    await pool?.end();
  });

  test("does not come back with a token that is still valid", async () => {
    const identity = randomUUID();
    expect((await signIn(identity))?.user.identityProviderId).toBe(identity);
    expect(await deliver(identity)).toBe(200);

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await signIn(identity)).toBeNull();
      expect(warn.mock.calls).toEqual([
        ["[Auth] Sign-in refused: the account was deleted"],
      ]);
      expect(error.mock.calls).toEqual([]);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
    expect(await usersOf(identity)).toEqual([]);
  });

  test("does not come back when its row was kept for its work", async () => {
    const identity = randomUUID();
    const user = (await signIn(identity))!.user;
    const [team] = await db
      .insert(schema.organizationTable)
      .values({ idpOrganizationId: `idp-${randomUUID()}` })
      .returning();
    await db.insert(schema.repositoryTable).values({
      ownerId: user.id,
      organizationId: team!.id,
      name: "kept",
      slug: `kept-${randomUUID().slice(0, 8)}`,
    });

    expect(await deliver(identity)).toBe(200);
    expect(await signIn(identity)).toBeNull();
    expect(await signIn(identity.toUpperCase())).toBeNull();
    expect(await usersOf(identity)).toEqual([]);
    const [kept] = await db
      .select()
      .from(schema.userTable)
      .where(eq(schema.userTable.id, user.id));
    expect(kept?.name).toBe("Deleted user");
  });

  test("is recorded before it ever signed in, once however often it is delivered", async () => {
    const identity = randomUUID();
    expect(await deliver(identity)).toBe(200);
    expect(await deliver(identity)).toBe(200);
    expect(await recordsOf(identity)).toHaveLength(1);
    expect(await signIn(identity)).toBeNull();
    expect(await usersOf(identity)).toEqual([]);
  });

  test("does not stop anyone else, new or returning", async () => {
    await deliver(randomUUID());
    const identity = randomUUID();
    const first = await signIn(identity);
    expect(first).not.toBeNull();
    expect((await signIn(identity))?.user.id).toBe(first!.user.id);
  });

  test("is not recorded by a delivery that is refused or fails", async () => {
    const identity = randomUUID();
    expect(await deliver(identity, "00")).toBe(401);
    expect(await deliver("not-an-id")).toBe(400);
    expect(await deliver(undefined)).toBe(400);

    await expect(
      db.transaction(async (tx) => {
        await deleteUserByIdentity(tx as unknown as Database, identity);
        throw new Error("the deletion failed later on");
      }),
    ).rejects.toThrow();
    expect(await recordsOf(identity)).toEqual([]);
    expect(await signIn(identity)).not.toBeNull();
  });

  test("an existing user signs in without waiting for the identity lock", async () => {
    const identity = randomUUID();
    await signIn(identity);
    const held = await holdOpen((tx) => lockIdentity(tx, identity));
    expect(await signIn(identity)).not.toBeNull();
    await held.commit();
  });

  test("a sign-in during the deletion waits for it, and is refused", async () => {
    const identity = randomUUID();
    const deletion = await holdOpen((tx) => deleteUserByIdentity(tx, identity));
    const signingIn = signIn(identity);
    await waitForBlocked("advisory");
    await deletion.commit();

    expect(await signingIn).toBeNull();
    expect(await usersOf(identity)).toEqual([]);
  });

  test("a sign-in that got in first is deleted by the deletion that waited", async () => {
    const identity = randomUUID();
    const handle = `u-${randomUUID()}`;
    // Holds the handle the sign-in inserts, so it stops with the lock held
    const blocker = await holdOpen((tx) =>
      tx.insert(schema.userTable).values({
        identityProviderId: randomUUID(),
        name: handle,
        username: handle,
        email: `${handle}@example.com`,
      }),
    );
    const signingIn = signIn(identity, handle);
    await waitForBlocked("transactionid");
    const deletion = deliver(identity);
    await waitForBlocked("advisory");
    await blocker.commit();

    // The taken handle ends the first try and releases the lock, so the
    // account is either created before the deletion or refused after it
    await signingIn;
    expect(await deletion).toBe(200);
    expect(await usersOf(identity)).toEqual([]);
    expect(await recordsOf(identity)).toHaveLength(1);
  });

  test("sign-ins racing the deletion never leave a user", async () => {
    for (let round = 0; round < 15; round++) {
      const identity = randomUUID();
      await Promise.all([
        signIn(identity),
        deliver(identity),
        signIn(identity),
        signIn(identity),
      ]);
      expect(await usersOf(identity)).toEqual([]);
      expect(await signIn(identity)).toBeNull();
    }
  });

  test("a service user is not seeded again after its account was deleted", async () => {
    const [deleted, live] = [randomUUID(), randomUUID()].map(
      (identityProviderId) =>
        ({
          identityProviderId,
          username: `svc-${identityProviderId}`,
          name: "Service",
          email: `${identityProviderId}@service.test`,
        }) as ServiceUserDef,
    ) as [ServiceUserDef, ServiceUserDef];
    await deliver(deleted.identityProviderId);

    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const outcomes = await seedServiceUsers(db, [deleted, live]);
      expect(outcomes.map(({ status }) => status)).toEqual([
        "deleted",
        "created",
      ]);
    } finally {
      error.mockRestore();
    }
    expect(await usersOf(deleted.identityProviderId)).toEqual([]);
  });
});
