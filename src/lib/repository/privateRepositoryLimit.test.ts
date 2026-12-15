import { describe, expect, test } from "bun:test";

import { repositoryPatchMakesPrivate } from "lib/graphql/plugins/authorization/Repository.plugin";
import { allowsAnotherPrivateRepository } from "./privateRepositoryLimit";

const dbWith = (privateRepositories: number) => {
  const calls: unknown[] = [];
  const db = {
    query: {
      repositoryTable: {
        findMany: async (args: unknown) => {
          calls.push(args);
          return Array.from({ length: privateRepositories }, (_, i) => ({
            id: `repo-${i}`,
          }));
        },
      },
    },
  } as unknown as Parameters<typeof allowsAnotherPrivateRepository>[0];
  return { db, calls };
};

describe("allowsAnotherPrivateRepository", () => {
  test("asks the plan with the workspace's current private count", async () => {
    const { db } = dbWith(3);
    const asked: Array<[string, number]> = [];

    const allowed = await allowsAnotherPrivateRepository(
      db,
      "org-row",
      async (organizationId, count) => {
        asked.push([organizationId, count]);
        return true;
      },
    );

    expect(allowed).toBe(true);
    expect(asked).toEqual([["org-row", 3]]);
  });

  test("refuses when the plan has no room", async () => {
    const { db } = dbWith(5);
    expect(
      await allowsAnotherPrivateRepository(db, "org-row", async () => false),
    ).toBe(false);
  });
});

describe("repositoryPatchMakesPrivate", () => {
  test("only a patch that sets private visibility", () => {
    expect(repositoryPatchMakesPrivate({ visibility: "private" })).toBe(true);
    expect(repositoryPatchMakesPrivate({ visibility: "PRIVATE" })).toBe(true);
    expect(repositoryPatchMakesPrivate({ visibility: "public" })).toBe(false);
    expect(repositoryPatchMakesPrivate({ description: "x" })).toBe(false);
    expect(repositoryPatchMakesPrivate(null)).toBe(false);
    expect(repositoryPatchMakesPrivate(undefined)).toBe(false);
  });
});
