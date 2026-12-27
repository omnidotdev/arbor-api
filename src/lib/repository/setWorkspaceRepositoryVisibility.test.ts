import { describe, expect, test } from "bun:test";

import { PRIVATE_REPOSITORY_LIMIT_MESSAGE } from "./privateRepositoryLimit";
import {
  VISIBILITY_ROLE_MESSAGE,
  setWorkspaceRepositoryVisibility,
} from "./setWorkspaceRepositoryVisibility";

import type { OrganizationClaim } from "@omnidotdev/providers";
import type { ResolvedUser } from "lib/auth/resolveUserFromToken";
import type { PrivateRepositoryLimitCheck } from "./privateRepositoryLimit";
import type { SetWorkspaceRepositoryVisibilityArgs } from "./setWorkspaceRepositoryVisibility";

/** Keystone's seeded service user (lib/auth/serviceUsers) */
const product = {
  id: "svc-keystone",
  identityProviderId: "17362f35-7ff9-44e3-9fd3-99ed4adf36d9",
};

const claim = (id: string, roles = ["owner"]): OrganizationClaim =>
  ({ id, name: id, slug: id, type: "team", roles, teams: [] }) as const;

const member = (orgs: OrganizationClaim[]): ResolvedUser =>
  ({
    user: { id: "user-bob", username: "bob" },
    organizations: orgs,
    scope: { permission: "write", repositories: null },
  }) as unknown as ResolvedUser;

type Row = Record<string, unknown>;

/** A predicate built by a `where` callback, evaluated against plain rows */
type Pred = { col: string; val: unknown } | { all: Pred[] };
const ops = {
  eq: (col: string, val: unknown): Pred => ({ col, val }),
  and: (...all: Pred[]): Pred => ({ all }),
};
const columns = new Proxy({}, { get: (_t, key) => String(key) });
const matches = (row: Row, pred: Pred): boolean =>
  "all" in pred
    ? pred.all.every((p) => matches(row, p))
    : row[pred.col] === pred.val;

type Where = (table: unknown, o: typeof ops) => Pred;

interface World {
  organizations: Row[];
  repositories: Row[];
  updates: Row[];
  /** Workspace locks taken, one per transaction that took one */
  locks: number;
}

const makeDb = (world: World) => {
  const find = (rows: Row[]) => ({
    findFirst: async (opts: {
      where: Where;
      with?: { collaborators?: { where: Where } };
    }) => {
      const row = rows.find((r) => matches(r, opts.where(columns, ops)));
      if (!row) return null;
      const collabWhere = opts.with?.collaborators?.where;
      return {
        ...row,
        collaborators: collabWhere
          ? ((row.collaborators as Row[]) ?? []).filter((c) =>
              matches(c, collabWhere(columns, ops)),
            )
          : row.collaborators,
      };
    },
    findMany: async (opts: { where: Where }) =>
      rows.filter((r) => matches(r, opts.where(columns, ops))),
  });

  const db = {
    query: {
      organizationTable: find(world.organizations),
      repositoryTable: find(world.repositories),
    },
    execute: async () => {
      world.locks += 1;
    },
    update: () => ({
      set: (values: Row) => ({
        where: () => ({
          returning: async () => {
            world.updates.push(values);
            const repository = world.repositories[0];
            return repository ? [{ ...repository, ...values }] : [];
          },
        }),
      }),
    }),
  };

  return {
    ...db,
    transaction: async (fn: (tx: typeof db) => Promise<unknown>) => fn(db),
  } as unknown as SetWorkspaceRepositoryVisibilityArgs["db"];
};

const world = (overrides: Partial<World> = {}): World => ({
  organizations: [
    { id: "org-ws", idpOrganizationId: "idp-ws", deletedAt: null },
  ],
  repositories: [
    {
      id: "repo-site",
      slug: "site-demo",
      visibility: "public",
      organizationId: "org-ws",
      collaborators: [{ userId: product.id, permission: "write" }],
    },
  ],
  updates: [],
  locks: 0,
  ...overrides,
});

const run = (
  w: World,
  {
    observer = product as SetWorkspaceRepositoryVisibilityArgs["observer"],
    memberToken = "member-token" as string | null,
    resolved = member([claim("idp-ws", ["admin"])]) as ResolvedUser | null,
    visibility = "private" as "public" | "private",
    slug = "site-demo",
    checkLimit = (async () => true) as PrivateRepositoryLimitCheck,
  } = {},
) => {
  const reindexed: string[] = [];
  return {
    reindexed,
    result: setWorkspaceRepositoryVisibility({
      observer,
      memberToken,
      input: { idpOrganizationId: "idp-ws", slug, visibility },
      db: makeDb(w),
      resolveMember: async () => resolved,
      checkLimit,
      reindex: async (repository) => {
        reindexed.push(repository.id);
      },
    }),
  };
};

describe("setWorkspaceRepositoryVisibility", () => {
  test("makes a managed repository private for a workspace admin", async () => {
    const w = world();
    const { result, reindexed } = run(w);

    expect(await result).toEqual({
      rowId: "repo-site",
      slug: "site-demo",
      visibility: "private",
      error: null,
    });
    expect(w.updates).toHaveLength(1);
    expect(w.updates[0]?.visibility).toBe("private");
    // counted and written under the workspace's lock
    expect(w.locks).toBe(1);
    expect(reindexed).toEqual(["repo-site"]);
  });

  test("makes it public again, which no plan limits", async () => {
    const w = world();
    w.repositories[0]!.visibility = "private";
    let asked = false;
    const { result } = run(w, {
      visibility: "public",
      checkLimit: async () => {
        asked = true;
        return false;
      },
    });

    expect((await result).visibility).toBe("public");
    expect(asked).toBe(false);
  });

  test("an unchanged visibility succeeds without a write", async () => {
    const w = world();
    const { result } = run(w, { visibility: "public" });

    expect((await result).error).toBeNull();
    expect(w.updates).toHaveLength(0);
  });

  test("refuses at the workspace's private repository limit", async () => {
    const w = world();
    w.repositories.push({
      id: "repo-other",
      slug: "other",
      visibility: "private",
      organizationId: "org-ws",
      collaborators: [],
    });
    const counts: number[] = [];
    const { result } = run(w, {
      checkLimit: async (_organizationId, count) => {
        counts.push(count);
        return false;
      },
    });

    expect((await result).error).toBe(PRIVATE_REPOSITORY_LIMIT_MESSAGE);
    expect(counts).toEqual([1]);
    expect(w.updates).toHaveLength(0);
  });

  test("only a first-party product acting for members", async () => {
    const stranger = { id: "user-x", identityProviderId: "not-a-service" };
    const { result } = run(world(), { observer: stranger });
    expect((await result).error).toBe("Unauthorized");

    const { result: anonymous } = run(world(), { observer: null });
    expect((await anonymous).error).toBe("Unauthorized");
  });

  test("needs the member's token, and one that resolves", async () => {
    expect((await run(world(), { memberToken: null }).result).error).toBe(
      "A member token is required",
    );
    expect((await run(world(), { resolved: null }).result).error).toBe(
      "Unauthorized",
    );
  });

  test("a plain member is refused, a non-member learns nothing", async () => {
    const w = world();
    expect(
      (await run(w, { resolved: member([claim("idp-ws", ["member"])]) }).result)
        .error,
    ).toBe(VISIBILITY_ROLE_MESSAGE);
    expect(
      (await run(w, { resolved: member([claim("idp-other")]) }).result).error,
    ).toBe("Unauthorized");
    expect(w.updates).toHaveLength(0);
  });

  test("only a repository the product manages", async () => {
    const w = world();
    w.repositories[0]!.collaborators = [
      { userId: product.id, permission: "read" },
    ];
    expect((await run(w).result).error).toBe("Repository not found");

    const unknown = run(world(), { slug: "site-missing" });
    expect((await unknown.result).error).toBe("Repository not found");
  });

  test("a deleted workspace has no repositories to change", async () => {
    const w = world({
      organizations: [
        { id: "org-ws", idpOrganizationId: "idp-ws", deletedAt: "2026-12-01" },
      ],
    });
    expect((await run(w).result).error).toBe("Repository not found");
  });
});
