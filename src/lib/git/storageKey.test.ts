import { describe, expect, test } from "bun:test";

import {
  idStorageKey,
  legacyStorageKey,
  storageKeyFor,
  storageKeyWithOwner,
} from "./storageKey";

const ID = "0b0f7d5e-3c1a-4c53-9a55-0d8f7a3b2c1d";
const OTHER_ID = "7a7f7d5e-3c1a-4c53-9a55-0d8f7a3b2c1d";

/** A db stub whose user lookup answers `username` and records the queried id */
const userDb = (username: string | null) => {
  const lookups: string[] = [];
  const db = {
    query: {
      userTable: {
        findFirst: async (args: {
          where: (
            table: { id: string },
            ops: { eq: (column: string, value: string) => string },
          ) => string;
        }) => {
          lookups.push(
            args.where({ id: "id" }, { eq: (_column, value) => value }),
          );
          return username ? { username } : undefined;
        },
      },
    },
  } as unknown as Parameters<typeof storageKeyFor>[1];
  return { db, lookups };
};

describe("storageKeyFor", () => {
  test("a legacy workspace repository is stored under its owner's username, not the workspace slug", async () => {
    const { db, lookups } = userDb(null);
    const row = {
      id: ID,
      slug: "site",
      storageKey: null,
      ownerId: "u1",
      owner: { username: "brian" },
      organization: { slug: "omni" },
    };
    expect(await storageKeyFor(row, db)).toEqual({
      owner: "brian",
      name: "site",
    });
    expect(lookups).toEqual([]);
  });

  test("looks a legacy owner up by id when the relation is not loaded", async () => {
    const { db, lookups } = userDb("brian");
    expect(
      await storageKeyFor(
        { id: ID, slug: "site", storageKey: null, ownerId: "u1" },
        db,
      ),
    ).toEqual({ owner: "brian", name: "site" });
    expect(lookups).toEqual(["u1"]);
  });

  test("an id-keyed repository is stored under its id, whoever owns it and whatever its name", async () => {
    const { db, lookups } = userDb("brian");
    for (const owner of [{ username: "brian" }, { username: "kim" }, null])
      expect(
        await storageKeyFor(
          { id: ID, slug: "renamed", storageKey: ID, ownerId: "u1", owner },
          db,
        ),
      ).toEqual({ owner: "_id", name: ID });
    expect(lookups).toEqual([]);
  });

  test("is null when no legacy owner can be found", async () => {
    const row = { id: ID, slug: "site", storageKey: null };
    expect(
      await storageKeyFor({ ...row, ownerId: "u1" }, userDb(null).db),
    ).toBe(null);
    expect(await storageKeyFor(row, userDb("x").db)).toBe(null);
  });

  test("throws rather than guess when the row was read without its storage key", async () => {
    const row = { id: ID, slug: "site", owner: { username: "brian" } };
    expect(
      storageKeyFor(
        row as unknown as Parameters<typeof storageKeyFor>[0],
        userDb(null).db,
      ),
    ).rejects.toThrow("without its storage key");
  });

  test("throws when the key is another repository's id", () => {
    expect(() =>
      storageKeyWithOwner(
        { id: ID, slug: "site", storageKey: OTHER_ID },
        "brian",
      ),
    ).toThrow("does not match its id");
  });
});

describe("storage key namespaces", () => {
  test("no username can name the id directory, or leave its own", () => {
    for (const username of ["_id", "..", ".", "", "a/b", ".arbor-hooks", null])
      expect(legacyStorageKey(username, ID)).toBe(null);
  });

  test("only a canonical repository id makes an id key", () => {
    for (const id of ["", "..", "site", `${ID}/..`, ID.toUpperCase()])
      expect(() => idStorageKey(id)).toThrow();
  });
});
