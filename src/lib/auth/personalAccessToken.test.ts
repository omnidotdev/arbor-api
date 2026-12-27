import { describe, expect, spyOn, test } from "bun:test";

import { AuthUnavailableError } from "./authUnavailable";
import {
  PAT_PREFIX,
  createPersonalAccessTokenRecord,
  generatePersonalAccessToken,
  hashPersonalAccessToken,
  isPersonalAccessToken,
  resolveUserFromPat,
  resolveUserFromPatOrThrow,
} from "./personalAccessToken";
import { UNRESTRICTED_SCOPE } from "./tokenScope";

import type { SelectUser } from "lib/db/schema";

/** Build a minimal user row for tests */
const makeUser = (overrides: Partial<SelectUser> = {}): SelectUser =>
  ({
    id: "user-1",
    identityProviderId: "idp-1",
    name: "Test User",
    username: "test",
    avatarUrl: null,
    email: "test@example.com",
    bio: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  }) as SelectUser;

/** ISO string offset from now by the given milliseconds */
const isoOffset = (ms: number) => new Date(Date.now() + ms).toISOString();

/**
 * Stub db for resolveUserFromPat. `findFirst` returns the given row; `update`
 * returns a thenable chain whose terminal call resolves (and records that the
 * lastUsedAt write was attempted).
 */
const makeResolveDb = (
  row: unknown,
  onUpdate?: () => void,
): Parameters<typeof resolveUserFromPat>[1] =>
  ({
    query: {
      personalAccessTokenTable: {
        findFirst: async (_args: unknown) => row,
      },
    },
    update: () => ({
      set: () => ({
        where: () => {
          onUpdate?.();
          return Promise.resolve();
        },
      }),
    }),
  }) as unknown as Parameters<typeof resolveUserFromPat>[1];

describe("token generation and hashing", () => {
  test("generates a token with the arbor_pat_ prefix", () => {
    const { token } = generatePersonalAccessToken();
    expect(token.startsWith(PAT_PREFIX)).toBe(true);
    expect(isPersonalAccessToken(token)).toBe(true);
  });

  test("hash is the sha256 hex of the plaintext and never the plaintext", () => {
    const { token, tokenHash } = generatePersonalAccessToken();
    expect(tokenHash).toBe(hashPersonalAccessToken(token));
    expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenHash).not.toContain(token);
  });

  test("tokenPrefix is a short non-secret slice of the token", () => {
    const { token, tokenPrefix } = generatePersonalAccessToken();
    expect(token.startsWith(tokenPrefix)).toBe(true);
    expect(tokenPrefix.length).toBeLessThan(token.length);
  });

  test("tokens are high-entropy and unique per call", () => {
    const a = generatePersonalAccessToken();
    const b = generatePersonalAccessToken();
    expect(a.token).not.toBe(b.token);
    expect(a.tokenHash).not.toBe(b.tokenHash);
  });

  test("isPersonalAccessToken rejects non-PAT credentials", () => {
    expect(isPersonalAccessToken("eyJhbGciOi.jwt.token")).toBe(false);
    expect(isPersonalAccessToken("")).toBe(false);
  });
});

describe("resolveUserFromPat", () => {
  test("resolves the owning user for a valid, non-expired token", async () => {
    const user = makeUser();
    let updated = false;
    const db = makeResolveDb(
      { id: "pat-1", userId: user.id, expiresAt: null, user },
      () => {
        updated = true;
      },
    );

    const resolved = await resolveUserFromPat(`${PAT_PREFIX}valid`, db);

    expect(resolved?.user.id).toBe(user.id);
    // PATs carry no IDP org claims
    expect(resolved?.organizations).toEqual([]);
    // whatever claims a token acts under are served from the mirror, so they
    // are never written back into it
    expect(resolved?.claimsSource).toBe("mirror");
    // lastUsedAt best-effort write attempted
    expect(updated).toBe(true);
  });

  test("starts a refresh of the owner's memberships without waiting on it", async () => {
    const user = makeUser();
    const refreshed: string[] = [];
    const db = makeResolveDb({
      id: "pat-1",
      userId: user.id,
      expiresAt: null,
      user,
    });
    let finishRefresh = () => {};
    const slowRefresh = (owner: { id: string }) => {
      refreshed.push(owner.id);
      return new Promise<void>((resolve) => {
        finishRefresh = resolve;
      });
    };

    // Resolves while the refresh is still running
    const resolved = await resolveUserFromPat(
      `${PAT_PREFIX}refresh`,
      db,
      slowRefresh,
    );

    expect(resolved?.user.id).toBe(user.id);
    expect(refreshed).toEqual([user.id]);
    finishRefresh();
  });

  test("a failed refresh never fails the token's request", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const user = makeUser();
      const db = makeResolveDb({
        id: "pat-1",
        userId: user.id,
        expiresAt: null,
        user,
      });

      const resolved = await resolveUserFromPat(
        `${PAT_PREFIX}refresh`,
        db,
        async () => {
          throw new Error("Warden down");
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(resolved?.user.id).toBe(user.id);
      expect(String(warn.mock.calls.at(-1)?.[0])).toContain(
        "Workspace directory refresh failed",
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("returns null for an unknown token", async () => {
    const db = makeResolveDb(undefined);
    const resolved = await resolveUserFromPat(`${PAT_PREFIX}unknown`, db);
    expect(resolved).toBeNull();
  });

  test("returns null for an expired token", async () => {
    const user = makeUser();
    const db = makeResolveDb({
      id: "pat-1",
      userId: user.id,
      expiresAt: isoOffset(-1000),
      user,
    });
    const resolved = await resolveUserFromPat(`${PAT_PREFIX}expired`, db);
    expect(resolved).toBeNull();
  });

  test("resolves a token whose expiry is in the future", async () => {
    const user = makeUser();
    const db = makeResolveDb({
      id: "pat-1",
      userId: user.id,
      expiresAt: isoOffset(60_000),
      user,
    });
    const resolved = await resolveUserFromPat(`${PAT_PREFIX}future`, db);
    expect(resolved?.user.id).toBe(user.id);
  });

  test("carries the token's permission and repository whitelist as its scope", async () => {
    const user = makeUser();
    const db = makeResolveDb({
      id: "pat-1",
      userId: user.id,
      expiresAt: null,
      permission: "read",
      repositories: [{ repositoryId: "repo-1" }, { repositoryId: "repo-2" }],
      user,
    });

    const resolved = await resolveUserFromPat(`${PAT_PREFIX}scoped`, db);

    expect(resolved?.scope.permission).toBe("read");
    // repositories with no ref/path patterns are unconfined within each repo
    expect(resolved?.scope.repositories).toEqual([
      { repositoryId: "repo-1", refPatterns: null, pathPatterns: null },
      { repositoryId: "repo-2", refPatterns: null, pathPatterns: null },
    ]);
  });

  test("carries a repository's ref and path patterns into the scope", async () => {
    const user = makeUser();
    const db = makeResolveDb({
      id: "pat-1",
      userId: user.id,
      expiresAt: null,
      permission: "write",
      repositories: [
        {
          repositoryId: "repo-1",
          refPatterns: ["refs/heads/agent/*"],
          pathPatterns: ["src/**"],
        },
      ],
      user,
    });

    const resolved = await resolveUserFromPat(`${PAT_PREFIX}refpath`, db);

    expect(resolved?.scope.repositories).toEqual([
      {
        repositoryId: "repo-1",
        refPatterns: ["refs/heads/agent/*"],
        pathPatterns: ["src/**"],
      },
    ]);
  });

  test("a token with no whitelisted repositories is unconfined", async () => {
    const user = makeUser();
    const db = makeResolveDb({
      id: "pat-1",
      userId: user.id,
      expiresAt: null,
      permission: "write",
      repositories: [],
      user,
    });

    const resolved = await resolveUserFromPat(`${PAT_PREFIX}unconfined`, db);

    // null (not []) so it reaches everything its owner can reach
    expect(resolved?.scope.repositories).toBeNull();
  });

  test("a token predating scopes keeps full authority", async () => {
    const user = makeUser();
    // No permission column and no repositories relation, as an old row reads
    const db = makeResolveDb({
      id: "pat-1",
      userId: user.id,
      expiresAt: null,
      user,
    });

    const resolved = await resolveUserFromPat(`${PAT_PREFIX}legacy`, db);

    expect(resolved?.scope.permission).toBe("write");
    expect(resolved?.scope.repositories).toBeNull();
  });

  test("returns null for a credential that is not a PAT (no lookup)", async () => {
    let lookedUp = false;
    const db = {
      query: {
        personalAccessTokenTable: {
          findFirst: async () => {
            lookedUp = true;
            return undefined;
          },
        },
      },
      update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
    } as unknown as Parameters<typeof resolveUserFromPat>[1];

    const resolved = await resolveUserFromPat("not-a-pat", db);
    expect(resolved).toBeNull();
    expect(lookedUp).toBe(false);
  });
});

describe("createPersonalAccessTokenRecord", () => {
  /** Stub db whose insert captures the values it was given */
  const makeInsertDb = (captured: { values?: Record<string, unknown> }) =>
    ({
      insert: () => ({
        values: (values: Record<string, unknown>) => {
          captured.values = values;
          return {
            returning: async () => [
              {
                id: "pat-1",
                name: values.name,
                tokenPrefix: values.tokenPrefix,
                expiresAt: values.expiresAt,
                createdAt: new Date().toISOString(),
              },
            ],
          };
        },
      }),
    }) as unknown as Parameters<
      typeof createPersonalAccessTokenRecord
    >[0]["db"];

  /**
   * Stub db that captures both the token insert and any whitelist rows, so a
   * test can assert what the token was confined to.
   */
  const makeInsertDbWithScopes = (
    captured: { values?: Record<string, unknown> },
    scoped: Record<string, unknown>[],
  ) =>
    ({
      insert: (_table: unknown) => ({
        values: (
          values: Record<string, unknown> | Record<string, unknown>[],
        ) => {
          // the whitelist insert passes an array of rows
          if (Array.isArray(values)) {
            scoped.push(...values);
            return Promise.resolve();
          }

          captured.values = values;
          return {
            returning: async () => [
              {
                id: "pat-1",
                name: values.name,
                tokenPrefix: values.tokenPrefix,
                expiresAt: values.expiresAt,
                permission: values.permission,
                createdAt: new Date().toISOString(),
              },
            ],
          };
        },
      }),
    }) as unknown as Parameters<
      typeof createPersonalAccessTokenRecord
    >[0]["db"];

  test("pins userId to the authenticated observer and returns the plaintext once", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const db = makeInsertDb(captured);

    const payload = await createPersonalAccessTokenRecord({
      observer: { id: "observer-1" },
      name: "ci token",
      db,
    });

    // Ownership pinned server-side to the observer
    expect(captured.values?.userId).toBe("observer-1");
    // Only the hash is persisted, never the plaintext
    expect(captured.values?.tokenHash).toBe(
      hashPersonalAccessToken(payload.token),
    );
    expect(captured.values).not.toHaveProperty("token");
    // Plaintext returned once
    expect(payload.token.startsWith(PAT_PREFIX)).toBe(true);
    expect(payload.rowId).toBe("pat-1");
  });

  test("a repository-confined token cannot mint a token", async () => {
    // the minted token would carry the owner's full reach, so confinement
    // would no longer bound what the original credential can affect
    const captured: { values?: Record<string, unknown> } = {};
    const db = makeInsertDb(captured);

    await expect(
      createPersonalAccessTokenRecord({
        observer: { id: "observer-1" },
        name: "escape",
        callerScope: {
          permission: "write",
          repositories: [
            { repositoryId: "repo-1", refPatterns: null, pathPatterns: null },
          ],
        },
        db,
      }),
    ).rejects.toThrow("confined");
    expect(captured.values).toBeUndefined();
  });

  test("an unconfined credential mints tokens", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const db = makeInsertDb(captured);

    await createPersonalAccessTokenRecord({
      observer: { id: "observer-1" },
      name: "ci token",
      callerScope: UNRESTRICTED_SCOPE,
      db,
    });

    expect(captured.values?.userId).toBe("observer-1");
  });

  test("rejects an unauthenticated caller", async () => {
    const db = makeInsertDb({});
    await expect(
      createPersonalAccessTokenRecord({
        observer: null,
        name: "nope",
        db,
      }),
    ).rejects.toThrow("Unauthorized");
  });

  test("computes an absolute expiresAt from expiresInDays", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const db = makeInsertDb(captured);

    await createPersonalAccessTokenRecord({
      observer: { id: "observer-1" },
      name: "expiring",
      expiresInDays: 30,
      db,
    });

    const expiresAt = new Date(captured.values?.expiresAt as string).getTime();
    const expected = Date.now() + 30 * 86_400_000;
    // within a minute of the expected instant
    expect(Math.abs(expiresAt - expected)).toBeLessThan(60_000);
  });

  test("persists the requested permission", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const db = makeInsertDb(captured);

    await createPersonalAccessTokenRecord({
      observer: { id: "observer-1" },
      name: "read only",
      permission: "read",
      db,
    });

    expect(captured.values?.permission).toBe("read");
  });

  test("defaults to a write token when no permission is given", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const db = makeInsertDb(captured);

    await createPersonalAccessTokenRecord({
      observer: { id: "observer-1" },
      name: "default",
      db,
    });

    expect(captured.values?.permission).toBe("write");
  });

  test("rejects a permission that is not read or write", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const db = makeInsertDb(captured);

    await expect(
      createPersonalAccessTokenRecord({
        observer: { id: "observer-1" },
        name: "bogus",
        // a value outside the supported set must never reach the column, where
        // it would read as "not read" and therefore behave as write
        permission: "admin" as "read" | "write",
        db,
      }),
    ).rejects.toThrow("Invalid permission");
  });

  test("confines the token to the requested repositories with no ref/path limits", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const scoped: Record<string, unknown>[] = [];
    const db = makeInsertDbWithScopes(captured, scoped);

    await createPersonalAccessTokenRecord({
      observer: { id: "observer-1" },
      name: "confined",
      repositoryIds: ["repo-1", "repo-2"],
      db,
    });

    // the repositoryIds shorthand confines to whole repositories: null patterns
    expect(scoped).toEqual([
      {
        personalAccessTokenId: "pat-1",
        repositoryId: "repo-1",
        refPatterns: null,
        pathPatterns: null,
      },
      {
        personalAccessTokenId: "pat-1",
        repositoryId: "repo-2",
        refPatterns: null,
        pathPatterns: null,
      },
    ]);
  });

  test("persists per-repository ref and path patterns from structured scopes", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const scoped: Record<string, unknown>[] = [];
    const db = makeInsertDbWithScopes(captured, scoped);

    await createPersonalAccessTokenRecord({
      observer: { id: "observer-1" },
      name: "agent",
      repositoryScopes: [
        {
          repositoryId: "repo-1",
          refPatterns: ["refs/heads/agent/*"],
          pathPatterns: ["src/**"],
        },
      ],
      db,
    });

    expect(scoped).toEqual([
      {
        personalAccessTokenId: "pat-1",
        repositoryId: "repo-1",
        refPatterns: ["refs/heads/agent/*"],
        pathPatterns: ["src/**"],
      },
    ]);
  });

  test("writes no whitelist rows when no repositories are named", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const scoped: Record<string, unknown>[] = [];
    const db = makeInsertDbWithScopes(captured, scoped);

    await createPersonalAccessTokenRecord({
      observer: { id: "observer-1" },
      name: "unconfined",
      db,
    });

    expect(scoped).toEqual([]);
  });

  test("leaves expiresAt null when no lifetime is given", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const db = makeInsertDb(captured);

    await createPersonalAccessTokenRecord({
      observer: { id: "observer-1" },
      name: "forever",
      db,
    });

    expect(captured.values?.expiresAt).toBeNull();
  });

  test("computes an absolute expiresAt from expiresInSeconds, over expiresInDays", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const db = makeInsertDb(captured);

    await createPersonalAccessTokenRecord({
      observer: { id: "observer-1" },
      name: "short",
      expiresInSeconds: 900,
      expiresInDays: 30,
      db,
    });

    const expiresAt = new Date(captured.values?.expiresAt as string).getTime();
    expect(Math.abs(expiresAt - (Date.now() + 900_000))).toBeLessThan(5_000);
  });

  test("rejects a lifetime in seconds that is not a positive number", async () => {
    for (const expiresInSeconds of [
      0,
      -60,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      const captured: { values?: Record<string, unknown> } = {};
      await expect(
        createPersonalAccessTokenRecord({
          observer: { id: "observer-1" },
          name: "bad lifetime",
          expiresInSeconds,
          db: makeInsertDb(captured),
        }),
      ).rejects.toThrow("Invalid lifetime");
      expect(captured.values).toBeUndefined();
    }
  });

  test("stores the binding of a read token confined to one whole repository", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const scoped: Record<string, unknown>[] = [];
    const db = makeInsertDbWithScopes(captured, scoped);

    await createPersonalAccessTokenRecord({
      observer: { id: "fractal-builds" },
      name: "build read",
      permission: "read",
      repositoryIds: ["repo-1"],
      expiresInSeconds: 3600,
      boundOrganizationId: "org-row-1",
      db,
    });

    expect(captured.values?.boundOrganizationId).toBe("org-row-1");
    expect(scoped.map((row) => row.repositoryId)).toEqual(["repo-1"]);
  });

  test("leaves the binding out of an ordinary token's row", async () => {
    const captured: { values?: Record<string, unknown> } = {};
    const db = makeInsertDb(captured);

    await createPersonalAccessTokenRecord({
      observer: { id: "observer-1" },
      name: "ci token",
      db,
    });

    expect(captured.values).not.toHaveProperty("boundOrganizationId");
  });

  test("refuses a binding on anything but a read token for one whole repository", async () => {
    // a binding reads private repositories on its own, so it must never widen
    // into write, several repositories, or an unconfined token
    const cases: Array<
      Partial<Parameters<typeof createPersonalAccessTokenRecord>[0]>
    > = [
      { permission: "write", repositoryIds: ["repo-1"] },
      { permission: "read" },
      { permission: "read", repositoryIds: ["repo-1", "repo-2"] },
      {
        permission: "read",
        repositoryScopes: [
          { repositoryId: "repo-1", refPatterns: ["refs/heads/main"] },
        ],
      },
    ];

    for (const overrides of cases) {
      const captured: { values?: Record<string, unknown> } = {};
      await expect(
        createPersonalAccessTokenRecord({
          observer: { id: "fractal-builds" },
          name: "bad binding",
          boundOrganizationId: "org-row-1",
          db: makeInsertDbWithScopes(captured, []),
          ...overrides,
        }),
      ).rejects.toThrow("A bound token must read exactly one repository");
      expect(captured.values).toBeUndefined();
    }
  });
});

describe("resolveUserFromPat with a workspace-bound read token", () => {
  /** A minted build read token row for repo-1, bound to org-row-1 */
  const boundRow = (
    user: SelectUser,
    overrides: Record<string, unknown> = {},
  ) => ({
    id: "pat-bound",
    userId: user.id,
    expiresAt: isoOffset(60_000),
    permission: "read",
    boundOrganizationId: "org-row-1",
    repositories: [
      { repositoryId: "repo-1", refPatterns: null, pathPatterns: null },
    ],
    user,
    ...overrides,
  });

  /**
   * Stub db serving the token row and the bound repository's current home.
   * `membershipReads` counts reads of the organization membership mirror
   */
  const makeBoundDb = (
    row: unknown,
    repository: unknown,
    counters: { membershipReads: number; repositoryReads: number } = {
      membershipReads: 0,
      repositoryReads: 0,
    },
  ) =>
    ({
      query: {
        personalAccessTokenTable: { findFirst: async () => row },
        repositoryTable: {
          findFirst: async () => {
            counters.repositoryReads++;
            return repository;
          },
        },
        organizationMemberTable: {
          findMany: async () => {
            counters.membershipReads++;
            return [];
          },
        },
      },
      update: () => ({
        set: () => ({ where: () => Promise.resolve() }),
      }),
    }) as unknown as Parameters<typeof resolveUserFromPat>[1];

  const inWorkspace = {
    organizationId: "org-row-1",
    organization: { deletedAt: null },
  };

  test("carries the binding while the repository is still in the workspace", async () => {
    const user = makeUser({ id: "fractal-builds" });
    const counters = { membershipReads: 0, repositoryReads: 0 };
    const db = makeBoundDb(boundRow(user), inWorkspace, counters);

    const refreshed: string[] = [];
    const resolved = await resolveUserFromPat(
      `${PAT_PREFIX}bound`,
      db,
      async (owner) => {
        refreshed.push(owner.id);
      },
    );

    expect(resolved?.scope).toEqual({
      permission: "read",
      repositories: [
        { repositoryId: "repo-1", refPatterns: null, pathPatterns: null },
      ],
      boundOrganizationId: "org-row-1",
    });
    // checked against the repository's current home on this very use
    expect(counters.repositoryReads).toBe(1);
    // the binding is its only authority: no memberships of its owner
    expect(resolved?.organizations).toEqual([]);
    expect(counters.membershipReads).toBe(0);
    expect(refreshed).toEqual([]);
  });

  test("is dead once the repository moved to another workspace", async () => {
    const user = makeUser({ id: "fractal-builds" });
    const db = makeBoundDb(boundRow(user), {
      organizationId: "org-row-2",
      organization: { deletedAt: null },
    });

    expect(await resolveUserFromPat(`${PAT_PREFIX}moved`, db)).toBeNull();
  });

  test("is dead once the repository became personal or was deleted", async () => {
    const user = makeUser({ id: "fractal-builds" });

    const personal = makeBoundDb(boundRow(user), {
      organizationId: null,
      organization: null,
    });
    expect(
      await resolveUserFromPat(`${PAT_PREFIX}personal`, personal),
    ).toBeNull();

    const deleted = makeBoundDb(boundRow(user), undefined);
    expect(
      await resolveUserFromPat(`${PAT_PREFIX}deleted`, deleted),
    ).toBeNull();
  });

  test("is dead once the workspace was deleted", async () => {
    const user = makeUser({ id: "fractal-builds" });
    const db = makeBoundDb(boundRow(user), {
      organizationId: "org-row-1",
      organization: { deletedAt: new Date().toISOString() },
    });

    expect(await resolveUserFromPat(`${PAT_PREFIX}gone`, db)).toBeNull();
  });

  test("is dead once expired, before any repository lookup", async () => {
    const user = makeUser({ id: "fractal-builds" });
    const counters = { membershipReads: 0, repositoryReads: 0 };
    const db = makeBoundDb(
      boundRow(user, { expiresAt: isoOffset(-1000) }),
      inWorkspace,
      counters,
    );

    expect(await resolveUserFromPat(`${PAT_PREFIX}expired`, db)).toBeNull();
    expect(counters.repositoryReads).toBe(0);
  });

  test("fails closed on a bound row of any other shape", async () => {
    const user = makeUser({ id: "fractal-builds" });
    const shapes = [
      { permission: "write" },
      { repositories: [] },
      {
        repositories: [
          { repositoryId: "repo-1", refPatterns: null, pathPatterns: null },
          { repositoryId: "repo-2", refPatterns: null, pathPatterns: null },
        ],
      },
      {
        repositories: [
          {
            repositoryId: "repo-1",
            refPatterns: ["refs/heads/main"],
            pathPatterns: null,
          },
        ],
      },
    ];

    for (const shape of shapes) {
      const db = makeBoundDb(boundRow(user, shape), inWorkspace);
      expect(await resolveUserFromPat(`${PAT_PREFIX}odd`, db)).toBeNull();
    }
  });
});

describe("resolveUserFromPatOrThrow", () => {
  test("throws on a lookup failure instead of reading it as a bad token", async () => {
    const db = {
      query: {
        personalAccessTokenTable: {
          findFirst: async () => {
            throw new Error("database unreachable");
          },
        },
      },
    } as unknown as Parameters<typeof resolveUserFromPatOrThrow>[1];

    await expect(
      resolveUserFromPatOrThrow(`${PAT_PREFIX}any`, db),
    ).rejects.toThrow("database unreachable");
    // An entry point gets an error it can answer "try again" to
    const error = spyOn(console, "error").mockImplementation(() => {});
    await expect(
      resolveUserFromPat(`${PAT_PREFIX}any`, db),
    ).rejects.toBeInstanceOf(AuthUnavailableError);
    expect(JSON.stringify(error.mock.calls)).not.toContain("unreachable");
    error.mockRestore();
  });
});
