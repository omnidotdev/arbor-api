import { describe, expect, test } from "bun:test";

import { createRepository } from "./createRepository";
import { stubSelect } from "./select.harness";

import type { OrganizationClaim } from "@omnidotdev/providers";

const orgClaim = (
  id: string,
  roles: string[] = ["member"],
): OrganizationClaim =>
  ({ id, name: "Org", slug: "org", type: "team", roles, teams: [] }) as const;

/**
 * Stub db. `organization` is the row returned for an organization lookup, and
 * `inserted` captures what the repository insert was given.
 */
const makeDb = (opts: {
  organization?: {
    id: string;
    idpOrganizationId: string;
    repositories: { visibility: string }[];
  } | null;
  insertFails?: boolean;
  /** Username of the repository's owner, its storage path owner */
  ownerUsername?: string;
  captured?: {
    values?: Record<string, unknown>;
    membership?: Record<string, unknown>;
    deleted?: string[];
    /** Repository ids whose storage was recorded for removal */
    purges?: unknown[];
    /** Whether the workspace's private-repository lock was taken */
    locked?: boolean;
  };
}) => {
  const deleted: string[] = [];
  if (opts.captured) opts.captured.deleted = deleted;
  // the id the insert chose, as the created row carries it
  let createdId: unknown;

  const db = {
    query: {
      organizationTable: {
        findFirst: async () => opts.organization ?? null,
      },
      userTable: {
        findFirst: async () => ({
          username: opts.ownerUsername ?? "alice",
        }),
      },
      repositoryTable: {
        findFirst: async () => ({
          id: createdId,
          slug: "my-repo",
          storageKey: createdId,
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
    select: stubSelect(),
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
        // the storage removal record, not the repository insert
        if ("repositoryId" in values) {
          if (opts.captured) opts.captured.purges = [values.repositoryId];
          return { onConflictDoNothing: async () => {} };
        }
        createdId = values.id;
        if (opts.captured) opts.captured.values = values;
        return {
          returning: async () =>
            opts.insertFails ? [] : [{ id: values.id, slug: values.slug }],
        };
      },
    }),
    delete: () => ({
      where: (arg: unknown) => {
        deleted.push(String(arg));
        return Promise.resolve();
      },
    }),
  };

  return {
    ...db,
    transaction: async (fn: (tx: typeof db) => Promise<unknown>) => fn(db),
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
    // stored under its id from the start, never under its owner and slug
    const id = captured.values?.id as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(captured.values?.storageKey).toBe(id);
    expect(result.rowId).toBe(id);
    // ownership is pinned to the observer, never taken from input
    expect(captured.values?.ownerId).toBe("user-1");
    expect(initialized).toEqual(["_id", id]);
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

  test("removes the row when storage initialization fails", async () => {
    const captured: {
      values?: Record<string, unknown>;
      deleted?: string[];
      purges?: unknown[];
    } = {};

    const result = await createRepository({
      claimsSource: "identity",
      observer: { id: "user-1" },
      organizations: [],
      input: baseInput,
      db: makeDb({ captured }),
      initStorage: async () => false,
    });

    expect(result.error).toMatch(/initialize/i);
    // without this the row survives with no storage behind it, and the slug
    // stays taken by a repository that can never be cloned
    expect(captured.deleted?.length).toBe(1);
    // storage may have been set up all the same (the answer came too late),
    // so it is recorded for removal
    expect(captured.purges).toEqual([captured.values?.id]);
  });

  describe("path safety", () => {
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
      test(`refuses an owner ${JSON.stringify(ownerUsername)} that is no safe clone path, before any write`, async () => {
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

    test("accepts an email address as the owner path", async () => {
      const result = await createRepository({
        claimsSource: "identity",
        observer: { id: "user-1" },
        organizations: [],
        input: baseInput,
        db: makeDb({ ownerUsername: "someone+tag@example.com" }),
        initStorage: async () => true,
      });

      expect(result.error).toBeNull();
    });
  });
});
