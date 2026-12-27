import { describe, expect, spyOn, test } from "bun:test";

import { withDeletedIdentityGuard } from "./guardedDb.stub";
import { seedServiceUsers } from "./serviceUserSeed";

import type { ServiceUserDef } from "lib/auth/serviceUsers";

const def = (username: string): ServiceUserDef =>
  ({
    identityProviderId: `sub-${username}`,
    username,
    name: username,
    email: `${username}@service.test`,
  }) as ServiceUserDef;

/**
 * A users table holding `rows`, with Postgres' unique keys (sub, username,
 * email): an insert colliding on any of them does nothing, as
 * `on conflict do nothing` does. `failFor` throws for one username
 */
const usersTable = (
  rows: Array<{ id: string; sub: string; username: string; email: string }>,
  failFor?: string,
) => {
  let next = 0;
  // The seed reads back only the row of the user it just tried to insert
  let lastSub = "";

  const db = {
    insert: () => ({
      values: (value: {
        identityProviderId: string;
        username: string;
        email: string;
      }) => {
        lastSub = value.identityProviderId;
        return {
          onConflictDoNothing: () => ({
            returning: async () => {
              if (value.username === failFor) throw new Error("db refused");
              const taken = rows.some(
                (row) =>
                  row.sub === value.identityProviderId ||
                  row.username === value.username ||
                  row.email === value.email,
              );
              if (taken) return [];
              const id = `local-${++next}`;
              rows.push({
                id,
                sub: value.identityProviderId,
                username: value.username,
                email: value.email,
              });
              return [{ id }];
            },
          }),
        };
      },
    }),
    select: () => ({
      from: () => ({
        where: async () => rows.filter((row) => row.sub === lastSub),
      }),
    }),
  };

  return { db: withDeletedIdentityGuard(db) as never, rows };
};

describe("seedServiceUsers", () => {
  test("creates missing users and leaves present ones alone", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      const { db } = usersTable([
        {
          id: "local-existing",
          sub: "sub-keystone",
          username: "keystone",
          email: "keystone@service.test",
        },
      ]);

      expect(
        await seedServiceUsers(db, [def("keystone"), def("minter")]),
      ).toEqual([
        { username: "keystone", status: "present", localId: "local-existing" },
        { username: "minter", status: "created", localId: "local-1" },
      ]);
    } finally {
      info.mockRestore();
    }
  });

  test("skips a user whose handle another account holds, and seeds the rest", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { db, rows } = usersTable([
        {
          id: "local-human",
          sub: "sub-a-person",
          username: "minter",
          email: "person@example.test",
        },
      ]);

      const outcomes = await seedServiceUsers(db, [
        def("minter"),
        def("builds"),
      ]);

      expect(outcomes).toEqual([
        { username: "minter", status: "conflict" },
        { username: "builds", status: "created", localId: "local-1" },
      ]);
      // The person's account is untouched
      expect(rows[0]).toEqual({
        id: "local-human",
        sub: "sub-a-person",
        username: "minter",
        email: "person@example.test",
      });
      expect(String(error.mock.calls[0]?.[0])).toContain(
        "minter not seeded: another account holds its username or email",
      );
    } finally {
      info.mockRestore();
      error.mockRestore();
    }
  });

  test("a failure for one user is logged and the others are still seeded", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { db } = usersTable([], "keystone");

      expect(
        await seedServiceUsers(db, [def("keystone"), def("minter")]),
      ).toEqual([
        { username: "keystone", status: "failed" },
        { username: "minter", status: "created", localId: "local-1" },
      ]);
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      info.mockRestore();
      error.mockRestore();
    }
  });
});
