import { describe, expect, test } from "bun:test";

import { PRIVATE_REPOSITORY_LIMIT_MESSAGE } from "./privateRepositoryLimit";
import { setRepositoryVisibility } from "./setRepositoryVisibility";

type Visibility = "public" | "private";

interface StoredRepository {
  id: string;
  slug: string;
  ownerId: string;
  organizationId: string | null;
  visibility: Visibility;
  organization: { idpOrganizationId: string } | null;
  collaborators: Array<{ permission: string }>;
}

/**
 * A db holding one repository. Records every write: a plain update, or the
 * locked make-private transaction (`lock`, then its count and write)
 */
const dbWith = (
  repository: StoredRepository | undefined,
  { privateCount = 0 }: { privateCount?: number } = {},
) => {
  const writes: string[] = [];
  const update = () => ({
    set: (values: { visibility: Visibility }) => ({
      where: () => ({
        returning: async () => {
          writes.push(`update:${values.visibility}`);
          return repository ? [{ ...repository, ...values }] : [];
        },
      }),
    }),
  });
  const db = {
    query: {
      repositoryTable: { findFirst: async () => repository },
    },
    update,
    transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        execute: async () => {
          writes.push("lock");
        },
        query: {
          repositoryTable: {
            findFirst: async () => repository,
            findMany: async () =>
              Array.from({ length: privateCount }, (_, i) => ({ id: `p${i}` })),
          },
        },
        update,
      }),
  };
  return { db: db as never, writes };
};

const workspaceRepository = (
  overrides: Partial<StoredRepository> = {},
): StoredRepository => ({
  id: "repo-1",
  slug: "site",
  ownerId: "user-creator",
  organizationId: "org-row-1",
  visibility: "public",
  organization: { idpOrganizationId: "idp-ws" },
  collaborators: [],
  ...overrides,
});

const adminOf = (idp: string) => [{ id: idp, roles: ["admin"] }];
const oneAllowed = async (_org: string, count: number) => count < 1;
const noReindex = async () => {};

describe("setRepositoryVisibility", () => {
  test("a workspace admin makes a repository private through the workspace's lock", async () => {
    const { db, writes } = dbWith(workspaceRepository());

    const result = await setRepositoryVisibility({
      observer: { id: "user-admin" },
      organizations: adminOf("idp-ws"),
      input: { rowId: "repo-1", visibility: "private" },
      db,
      checkLimit: oneAllowed,
      reindex: noReindex,
    });

    expect(result).toEqual({
      rowId: "repo-1",
      slug: "site",
      visibility: "private",
      error: null,
    });
    expect(writes).toEqual(["lock", "update:private"]);
  });

  test("refused over the plan's private limit, writing nothing", async () => {
    const { db, writes } = dbWith(workspaceRepository(), { privateCount: 1 });

    const result = await setRepositoryVisibility({
      observer: { id: "user-admin" },
      organizations: adminOf("idp-ws"),
      input: { rowId: "repo-1", visibility: "private" },
      db,
      checkLimit: oneAllowed,
      reindex: noReindex,
    });

    expect(result.error).toBe(PRIVATE_REPOSITORY_LIMIT_MESSAGE);
    expect(writes).toEqual(["lock"]);
  });

  test("making a repository public, or a personal one private, is a single update", async () => {
    const workspace = dbWith(workspaceRepository({ visibility: "private" }));
    await setRepositoryVisibility({
      observer: { id: "user-admin" },
      organizations: adminOf("idp-ws"),
      input: { rowId: "repo-1", visibility: "public" },
      db: workspace.db,
      reindex: noReindex,
    });
    expect(workspace.writes).toEqual(["update:public"]);

    const personal = dbWith(
      workspaceRepository({
        ownerId: "user-owner",
        organizationId: null,
        organization: null,
      }),
    );
    await setRepositoryVisibility({
      observer: { id: "user-owner" },
      organizations: [],
      input: { rowId: "repo-1", visibility: "private" },
      db: personal.db,
      reindex: noReindex,
    });
    expect(personal.writes).toEqual(["update:private"]);
  });

  test("an admin collaborator may change it", async () => {
    const { db, writes } = dbWith(
      workspaceRepository({ collaborators: [{ permission: "admin" }] }),
    );

    const result = await setRepositoryVisibility({
      observer: { id: "user-collaborator" },
      organizations: [],
      input: { rowId: "repo-1", visibility: "private" },
      db,
      checkLimit: oneAllowed,
      reindex: noReindex,
    });

    expect(result.error).toBeNull();
    expect(writes).toEqual(["lock", "update:private"]);
  });

  test("a plain member, a write collaborator, an outsider, and a missing repository are refused alike", async () => {
    const cases = [
      {
        repository: workspaceRepository(),
        organizations: [{ id: "idp-ws", roles: ["member"] }],
      },
      {
        repository: workspaceRepository({
          collaborators: [{ permission: "write" }],
        }),
        organizations: [],
      },
      {
        repository: workspaceRepository(),
        organizations: adminOf("idp-other"),
      },
      { repository: undefined, organizations: adminOf("idp-ws") },
    ];

    for (const { repository, organizations } of cases) {
      const { db, writes } = dbWith(repository);
      const result = await setRepositoryVisibility({
        observer: { id: "user-x" },
        organizations,
        input: { rowId: "repo-1", visibility: "private" },
        db,
        reindex: noReindex,
      });

      expect(result.error).toBe("Unauthorized");
      expect(writes).toEqual([]);
    }
  });

  test("an unchanged visibility succeeds without a write", async () => {
    const { db, writes } = dbWith(
      workspaceRepository({ visibility: "private" }),
    );

    const result = await setRepositoryVisibility({
      observer: { id: "user-admin" },
      organizations: adminOf("idp-ws"),
      input: { rowId: "repo-1", visibility: "private" },
      db,
      reindex: noReindex,
    });

    expect(result.error).toBeNull();
    expect(writes).toEqual([]);
  });

  test("an anonymous caller and an unknown visibility are refused", async () => {
    const { db, writes } = dbWith(workspaceRepository());

    expect(
      (
        await setRepositoryVisibility({
          observer: null,
          organizations: adminOf("idp-ws"),
          input: { rowId: "repo-1", visibility: "private" },
          db,
        })
      ).error,
    ).toBe("Unauthorized");
    expect(
      (
        await setRepositoryVisibility({
          observer: { id: "user-admin" },
          organizations: adminOf("idp-ws"),
          input: { rowId: "repo-1", visibility: "secret" as Visibility },
          db,
        })
      ).error,
    ).toBe("Invalid visibility");
    expect(writes).toEqual([]);
  });
});
