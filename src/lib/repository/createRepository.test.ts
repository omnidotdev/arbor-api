import { describe, expect, test } from "bun:test";

import {
  repositoryRedirectTable,
  repositoryStorageTaskTable,
} from "lib/db/schema";
import { createRepository } from "./createRepository";

import type { OrganizationClaim } from "@omnidotdev/providers";

const orgClaim = (
  id: string,
  roles: string[] = ["member"],
): OrganizationClaim =>
  ({ id, name: "Org", slug: "org", type: "team", roles, teams: [] }) as const;

/**
 * Stub db. `organization` is the row returned for an organization lookup, and
 * `captured` records what was written. A transaction that throws (or whose
 * commit fails) rolls back what it wrote, as Postgres would
 */
const makeDb = (opts: {
  organization?: {
    id: string;
    idpOrganizationId: string;
    repositories: { visibility: string }[];
  } | null;
  insertFails?: boolean;
  /** Whether a deletion still has storage work pending at the path */
  pathPending?: boolean;
  /** Whether the creator's row is a deleted account's placeholder by now */
  placeholder?: boolean;
  /** The creator's username on the row locked for the creation, its storage path owner */
  ownerUsername?: string;
  /** The creator's username as read before the transaction (defaults to the owner's) */
  creatorUsername?: string;
  /** Whether the transaction fails to commit after its work succeeded */
  commitFails?: boolean;
  captured?: {
    values?: Record<string, unknown>;
    membership?: Record<string, unknown>;
    deleted?: string[];
    /** How many redirect deletes ran for the new repository's path */
    redirectsCleared?: number;
    /** Whether the workspace's private-repository lock was taken */
    locked?: boolean;
    /** Whether the creation's transaction rolled back */
    rolledBack?: boolean;
    /** Storage handed to the sweep after a creation that did not commit */
    orphanedStorage?: Record<string, unknown>;
  };
}) => {
  const deleted: string[] = [];
  if (opts.captured) opts.captured.deleted = deleted;

  const db = {
    // the creator's username, then the pending storage tasks at the path
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          const rows =
            table === repositoryStorageTaskTable
              ? opts.pathPending
                ? [{ id: "task-1" }]
                : []
              : [
                  {
                    username:
                      opts.ownerUsername ?? opts.creatorUsername ?? "alice",
                    email: opts.placeholder
                      ? "deleted-0a1b@users.invalid"
                      : "alice@example.com",
                  },
                ];
          return Object.assign(Promise.resolve(rows), {
            limit: async () => rows,
            for: async () => rows,
          });
        },
      }),
    }),
    query: {
      organizationTable: {
        findFirst: async () => opts.organization ?? null,
      },
      userTable: {
        findFirst: async () => ({
          username: opts.creatorUsername ?? opts.ownerUsername ?? "alice",
        }),
      },
      repositoryTable: {
        findFirst: async () => ({
          id: "repo-1",
          slug: "my-repo",
          owner: { username: opts.ownerUsername ?? "alice" },
          organization: null,
        }),
        // the workspace's private repositories, counted under its lock
        findMany: async () =>
          (opts.organization?.repositories ?? []).filter(
            (repo) => repo.visibility === "private",
          ),
      },
    },
    execute: async () => {
      if (opts.captured) opts.captured.locked = true;
    },
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        // the membership mirror insert, not the repository insert
        if ("roles" in values) {
          if (opts.captured) opts.captured.membership = values;
          return { onConflictDoNothing: async () => {} };
        }
        // a purge task for storage of a creation that did not commit
        if (values.kind === "purge") {
          if (opts.captured) opts.captured.orphanedStorage = values;
          return { onConflictDoNothing: async () => {} };
        }
        if (opts.captured) opts.captured.values = values;
        return {
          returning: async () =>
            opts.insertFails ? [] : [{ id: "repo-1", slug: values.slug }],
        };
      },
    }),
    delete: (table: unknown) => ({
      where: (arg: unknown) => {
        if (table === repositoryRedirectTable) {
          if (opts.captured)
            opts.captured.redirectsCleared =
              (opts.captured.redirectsCleared ?? 0) + 1;
          return Promise.resolve();
        }
        deleted.push(String(arg));
        return Promise.resolve();
      },
    }),
  };

  return {
    ...db,
    transaction: async (fn: (tx: typeof db) => Promise<unknown>) => {
      const before = opts.captured
        ? {
            values: opts.captured.values,
            redirectsCleared: opts.captured.redirectsCleared,
          }
        : null;
      const rollBack = () => {
        if (!opts.captured || !before) return;
        opts.captured.values = before.values;
        opts.captured.redirectsCleared = before.redirectsCleared;
        opts.captured.rolledBack = true;
      };
      try {
        const result = await fn(db);
        if (opts.commitFails) throw new Error("connection lost at commit");
        return result;
      } catch (err) {
        rollBack();
        throw err;
      }
    },
  } as unknown as Parameters<typeof createRepository>[0]["db"];
};

const baseInput = {
  name: "My Repo",
  slug: "my-repo",
  visibility: "public" as const,
};

describe("createRepository", () => {
  test("rejects an unauthenticated caller", async () => {
    const result = await createRepository({
      claimsSource: "identity",
      observer: null,
      organizations: [],
      input: baseInput,
      db: makeDb({}),
      initStorage: async () => true,
    });

    expect(result.error).toBe("Unauthorized");
  });

  test("creates a personal repository and initializes its storage", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const initialized: string[] = [];

    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [],
      input: baseInput,
      db: makeDb({ captured }),
      initStorage: async (owner, slug) => {
        initialized.push(owner, slug);
        return true;
      },
    });

    expect(result.error).toBeNull();
    expect(result.rowId).toBe("repo-1");
    // ownership is pinned to the observer, never taken from input
    expect(captured.values?.ownerId).toBe("user-1");
    expect(initialized).toEqual(["alice", "my-repo"]);
  });

  test("refuses an organization the caller is not a member of", async () => {
    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [orgClaim("idp-other")],
      input: { ...baseInput, organizationId: "org-1" },
      db: makeDb({
        organization: {
          id: "org-1",
          idpOrganizationId: "idp-org-1",
          repositories: [],
        },
      }),
      initStorage: async () => true,
    });

    expect(result.error).toBe("Unauthorized");
  });

  test("refuses a member without an owner or admin role", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    let initialized = false;

    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [orgClaim("idp-org-1", ["member"])],
      input: { ...baseInput, organizationId: "org-1" },
      db: makeDb({
        organization: {
          id: "org-1",
          idpOrganizationId: "idp-org-1",
          repositories: [],
        },
        captured,
      }),
      initStorage: async () => {
        initialized = true;
        return true;
      },
    });

    expect(result.error).toMatch(/owners and admins/);
    // refused before anything is written
    expect(captured.values).toBeUndefined();
    expect(initialized).toBe(false);
  });

  test("a non-member is refused before the role is considered", async () => {
    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      // owner of a different organization
      organizations: [orgClaim("idp-other", ["owner"])],
      input: { ...baseInput, organizationId: "org-1" },
      db: makeDb({
        organization: {
          id: "org-1",
          idpOrganizationId: "idp-org-1",
          repositories: [],
        },
      }),
      initStorage: async () => true,
    });

    // a non-member learns nothing about the organization
    expect(result.error).toBe("Unauthorized");
  });

  test("a caller with no organization claims (a delegated service user) cannot create in an organization", async () => {
    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "svc-keystone" },
      organizations: [],
      input: { ...baseInput, organizationId: "org-1" },
      db: makeDb({
        organization: {
          id: "org-1",
          idpOrganizationId: "idp-org-1",
          repositories: [],
        },
      }),
      initStorage: async () => true,
    });

    expect(result.error).toBe("Unauthorized");
  });

  for (const role of ["owner", "admin"]) {
    test(`an organization ${role} creates a repository in it`, async () => {
      const captured: { values?: Record<string, unknown> } = {};

      const result = await createRepository({
        claimsSource: "identity",
        observer: { id: "user-1" },
        organizations: [orgClaim("idp-org-1", [role])],
        input: { ...baseInput, organizationId: "org-1" },
        db: makeDb({
          organization: {
            id: "org-1",
            idpOrganizationId: "idp-org-1",
            repositories: [],
          },
          captured,
        }),
        initStorage: async () => true,
      });

      expect(result.error).toBeNull();
      expect(captured.values?.organizationId).toBe("org-1");
      expect(captured.values?.ownerId).toBe("user-1");
    });
  }

  test("mirrors the creator's membership, so the new repository is readable at once", async () => {
    const captured: {
      values?: Record<string, unknown>;
      membership?: Record<string, unknown>;
    } = {};

    await createRepository({
      observer: { id: "user-1" },
      organizations: [orgClaim("idp-org-1", ["admin"])],
      claimsSource: "identity",
      input: { ...baseInput, organizationId: "org-1" },
      db: makeDb({
        organization: {
          id: "org-1",
          idpOrganizationId: "idp-org-1",
          repositories: [],
        },
        captured,
      }),
      initStorage: async () => true,
    });

    expect(captured.membership).toMatchObject({
      userId: "user-1",
      organizationId: "org-1",
      roles: ["admin"],
    });
    // a new row counts as confirmed by the caller's claims now
    expect(captured.membership?.sessionConfirmedAt).toBe(
      captured.membership?.syncedAt,
    );
  });

  // An access token's claims are read from the mirror itself, so writing
  // them back could re-create a membership a removal just deleted, stamped as
  // if a session had confirmed it
  for (const claimsSource of ["mirror", null] as const) {
    test(`claims from ${claimsSource ?? "an unknown source"} create the repository but mirror no membership`, async () => {
      const captured: {
        values?: Record<string, unknown>;
        membership?: Record<string, unknown>;
      } = {};

      const result = await createRepository({
        observer: { id: "user-1" },
        organizations: [orgClaim("idp-org-1", ["admin"])],
        claimsSource,
        input: { ...baseInput, organizationId: "org-1" },
        db: makeDb({
          organization: {
            id: "org-1",
            idpOrganizationId: "idp-org-1",
            repositories: [],
          },
          captured,
        }),
        initStorage: async () => true,
      });

      expect(result.error).toBeNull();
      expect(captured.values?.organizationId).toBe("org-1");
      expect(captured.membership).toBeUndefined();
    });
  }

  test("a personal repository mirrors no membership", async () => {
    const captured: {
      values?: Record<string, unknown>;
      membership?: Record<string, unknown>;
    } = {};

    await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [orgClaim("idp-org-1", ["admin"])],
      input: baseInput,
      db: makeDb({ captured }),
      initStorage: async () => true,
    });

    expect(captured.membership).toBeUndefined();
  });

  test("refuses a private repository over the plan limit, counted under the workspace's lock", async () => {
    const captured: Parameters<typeof makeDb>[0]["captured"] = {};
    const counts: number[] = [];
    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [orgClaim("idp-org-1", ["admin"])],
      input: { ...baseInput, visibility: "private", organizationId: "org-1" },
      db: makeDb({
        organization: {
          id: "org-1",
          idpOrganizationId: "idp-org-1",
          repositories: [{ visibility: "private" }, { visibility: "public" }],
        },
        captured,
      }),
      initStorage: async () => true,
      checkLimit: async (_organizationId, count) => {
        counts.push(count);
        return false;
      },
    });

    expect(result.error).toMatch(/private repositories/i);
    expect(captured.locked).toBe(true);
    expect(counts).toEqual([1]);
    // nothing inserted
    expect(captured.values).toBeUndefined();
  });

  test("a public repository does not count against the private limit", async () => {
    let limitChecked = false;

    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [orgClaim("idp-org-1", ["owner"])],
      input: { ...baseInput, visibility: "public", organizationId: "org-1" },
      db: makeDb({
        organization: {
          id: "org-1",
          idpOrganizationId: "idp-org-1",
          repositories: [],
        },
      }),
      initStorage: async () => true,
      checkLimit: async () => {
        limitChecked = true;
        return false;
      },
    });

    expect(limitChecked).toBe(false);
    expect(result.error).toBeNull();
  });

  test("rolls the row back when storage initialization fails", async () => {
    const captured: {
      values?: Record<string, unknown>;
      deleted?: string[];
      rolledBack?: boolean;
    } = {};

    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [],
      input: baseInput,
      db: makeDb({ captured }),
      initStorage: async () => false,
    });

    expect(result.error).toBe("Failed to initialize git repository");
    // without this the row survives with no storage behind it, and the slug
    // stays taken by a repository that can never be cloned. The transaction
    // undoes it, so no separate delete runs
    expect(captured.rolledBack).toBe(true);
    expect(captured.values).toBeUndefined();
    expect(captured.deleted).toHaveLength(0);
  });

  test("storage created for a creation that does not commit goes to the sweep", async () => {
    const captured: {
      values?: Record<string, unknown>;
      orphanedStorage?: Record<string, unknown>;
    } = {};

    await expect(
      createRepository({
        claimsSource: "identity",
        observer: { id: "user-1" },
        organizations: [],
        input: baseInput,
        db: makeDb({ captured, commitFails: true }),
        initStorage: async () => true,
      }),
    ).rejects.toThrow();

    expect(captured.values).toBeUndefined();
    expect(captured.orphanedStorage).toMatchObject({
      repositoryId: "repo-1",
      kind: "purge",
      storageOwner: "alice",
      slug: "my-repo",
    });
  });

  test("storage is created inside the transaction, while the creator's row is held", async () => {
    let inTransaction = false;
    let initializedInTransaction = false;
    const db = makeDb({});
    const transaction = db.transaction.bind(db);
    Object.assign(db, {
      transaction: async (fn: Parameters<typeof transaction>[0]) => {
        inTransaction = true;
        try {
          return await transaction(fn);
        } finally {
          inTransaction = false;
        }
      },
    });

    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [],
      input: baseInput,
      db,
      initStorage: async () => {
        initializedInTransaction = inTransaction;
        return true;
      },
    });

    expect(result.error).toBeNull();
    // an account deletion waiting on the creator's row then sees the
    // repository with its storage in place, and moves or purges it
    expect(initializedInTransaction).toBe(true);
  });

  test("refuses a path a deletion has not finished clearing", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    let initialized = false;

    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [],
      input: baseInput,
      db: makeDb({ captured, pathPending: true }),
      initStorage: async () => {
        initialized = true;
        return true;
      },
    });

    // the old storage would otherwise become the new repository's history
    expect(result.error).toMatch(/not available yet/i);
    expect(captured.values).toBeUndefined();
    expect(initialized).toBe(false);
  });

  test("refuses a creator whose account was deleted meanwhile", async () => {
    const captured: { values?: Record<string, unknown> } = {};

    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [],
      input: baseInput,
      db: makeDb({ captured, placeholder: true }),
      initStorage: async () => true,
    });

    expect(result.error).toBe("Unauthorized");
    expect(captured.values).toBeUndefined();
  });

  test("keeps the redirect from its path when initialization fails", async () => {
    const captured: { redirectsCleared?: number } = {};

    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [],
      input: baseInput,
      db: makeDb({ captured }),
      initStorage: async () => false,
    });

    expect(result.error).toMatch(/initialize/i);
    expect(captured.redirectsCleared ?? 0).toBe(0);
  });

  test("a new repository replaces any redirect from its path", async () => {
    const captured: { redirectsCleared?: number } = {};

    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [],
      input: baseInput,
      db: makeDb({ captured }),
      initStorage: async () => true,
    });

    expect(result.error).toBeNull();
    expect(captured.redirectsCleared).toBe(1);
  });

  describe("storage path safety", () => {
    for (const slug of [
      "../victim/site",
      "..",
      ".hidden",
      "a/b",
      "a\\b",
      "",
      "-leading-dash",
    ]) {
      test(`refuses the slug ${JSON.stringify(slug)} before writing anything`, async () => {
        const captured: { values?: Record<string, unknown> } = {};
        const initialized: string[] = [];

        const result = await createRepository({
          claimsSource: "identity",
          observer: { id: "user-1" },
          organizations: [],
          input: { ...baseInput, slug },
          db: makeDb({ captured }),
          initStorage: async (owner, repoSlug) => {
            initialized.push(owner, repoSlug);
            return true;
          },
        });

        expect(result.error).toBe("Invalid slug");
        expect(captured.values).toBeUndefined();
        expect(initialized).toHaveLength(0);
      });
    }

    for (const ownerUsername of ["..", "a/..", "a\\b", ".arbor-hooks"]) {
      test(`refuses an owner ${JSON.stringify(ownerUsername)} that is no safe storage path, before any write`, async () => {
        const captured: {
          values?: Record<string, unknown>;
          deleted?: string[];
        } = {};
        const initialized: string[] = [];

        const result = await createRepository({
          claimsSource: "identity",
          observer: { id: "user-1" },
          organizations: [],
          input: baseInput,
          db: makeDb({ captured, ownerUsername }),
          initStorage: async (owner, repoSlug) => {
            initialized.push(owner, repoSlug);
            return true;
          },
        });

        expect(result.error).toBe("Invalid owner");
        expect(captured.values).toBeUndefined();
        expect(initialized).toHaveLength(0);
      });
    }

    test("refuses an owner whose username is unsafe by the time its row is locked", async () => {
      const captured: { values?: Record<string, unknown>; deleted?: string[] } =
        {};
      const initialized: string[] = [];

      const result = await createRepository({
        claimsSource: "identity",
        observer: { id: "user-1" },
        organizations: [],
        input: baseInput,
        db: makeDb({ captured, creatorUsername: "alice", ownerUsername: ".." }),
        initStorage: async (owner, repoSlug) => {
          initialized.push(owner, repoSlug);
          return true;
        },
      });

      expect(result.error).toBe("Invalid owner");
      expect(initialized).toHaveLength(0);
      expect(captured.values).toBeUndefined();
      expect(captured.deleted).toHaveLength(0);
    });

    test("accepts an email address as the owner path", async () => {
      const initialized: string[] = [];

      const result = await createRepository({
        claimsSource: "identity",
        observer: { id: "user-1" },
        organizations: [],
        input: baseInput,
        db: makeDb({ ownerUsername: "someone+tag@example.com" }),
        initStorage: async (owner, repoSlug) => {
          initialized.push(owner, repoSlug);
          return true;
        },
      });

      expect(result.error).toBeNull();
      expect(initialized).toEqual(["someone+tag@example.com", "my-repo"]);
    });
  });
});
