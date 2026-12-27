import { describe, expect, test } from "bun:test";

import { headAfterWrite } from "./headAfterWrite";

const ID = "0b0f7d5e-3c1a-4c53-9a55-0d8f7a3b2c1d";
const LEGACY = { owner: "alice", name: "site" };

/** A db whose row takes `moves` reads to say the storage moved */
const makeDb = (moves: number) => {
  let reads = 0;
  const db = {
    query: {
      repositoryTable: {
        findFirst: async () => ({
          id: ID,
          slug: "site",
          storageKey: ++reads > moves ? ID : null,
          owner: { username: "alice" },
        }),
      },
    },
  } as unknown as Parameters<typeof headAfterWrite>[2];
  return { db, reads: () => reads };
};

const headAt = (path: string | null) => async (owner: string, name: string) =>
  `${owner}/${name}` === path ? "abc" : null;

describe("headAfterWrite", () => {
  test("reads HEAD where the write went", async () => {
    const { db, reads } = makeDb(0);
    expect(await headAfterWrite(ID, LEGACY, db, headAt("alice/site"), 1)).toBe(
      "abc",
    );
    expect(reads()).toBe(0);
  });

  test("follows storage that moved right after the write, once that is recorded", async () => {
    const { db } = makeDb(2);
    expect(await headAfterWrite(ID, LEGACY, db, headAt(`_id/${ID}`), 1)).toBe(
      "abc",
    );
  });

  test("gives up on a repository that has no commit yet", async () => {
    const { db } = makeDb(100);
    expect(await headAfterWrite(ID, LEGACY, db, headAt(null), 1)).toBeNull();
  });

  test("never waits for storage already under its id", async () => {
    const { db, reads } = makeDb(0);
    expect(
      await headAfterWrite(ID, { owner: "_id", name: ID }, db, headAt(null), 1),
    ).toBeNull();
    expect(reads()).toBe(0);
  });
});
