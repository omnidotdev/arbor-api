import {
  afterEach,
  beforeAll,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";

import { AuthUnavailableError } from "./authUnavailable";
import { withDeletedIdentityGuard } from "./guardedDb.stub";
import {
  createArborTokenChecks,
  resolveUserFromToken,
  userFromClaims,
} from "./resolveUserFromToken";

import type { JWTPayload, JWTVerifyGetKey } from "jose";
import type { SelectUser } from "lib/db/schema";

const user = {
  id: "user-1",
  identityProviderId: "idp-1",
  name: "Test User",
  username: "test",
  email: "test@example.com",
} as SelectUser;

/** Stub db whose user upsert resolves to the test user */
const db = withDeletedIdentityGuard({
  insert: () => ({
    values: () => ({
      onConflictDoUpdate: () => ({ returning: async () => [user] }),
    }),
  }),
}) as unknown as Parameters<typeof resolveUserFromToken>[1];

const originalFetch = globalThis.fetch;

/** Arbor's own sign-in client in the tests below */
const TEST_CLIENT = "arbor-test-client";

/** Arbor's token check against a test identity provider, reading `globalThis.fetch` */
const verify = () =>
  createArborTokenChecks({
    authBaseUrl: "https://identity.test",
    audience: "https://api.arbor.test",
    clientIds: TEST_CLIENT,
    mode: "enforce",
    fetch: ((...args: Parameters<typeof fetch>) =>
      globalThis.fetch(...args)) as typeof fetch,
    logger: { info: () => {}, warn: () => {} },
  }).verify;

afterEach(() => {
  globalThis.fetch = originalFetch;
  setSystemTime();
});

describe("resolveUserFromToken", () => {
  test("rechecks a cached token with the identity provider after 30 seconds", async () => {
    let userinfoCalls = 0;
    let revoked = false;

    globalThis.fetch = (async () => {
      userinfoCalls++;

      if (revoked)
        return Response.json({ error: "invalid_token" }, { status: 401 });

      return Response.json({
        sub: user.identityProviderId,
        email: user.email,
        azp: TEST_CLIENT,
      });
    }) as unknown as typeof fetch;

    // An opaque token unique to this test, so no other test's cached claims apply
    const token = "opaque-revalidation-token";
    const start = Date.now();
    const check = verify();

    expect((await resolveUserFromToken(token, db, check))?.user.id).toBe(
      user.id,
    );

    // The token is revoked at the identity provider, e.g. by a sign-out
    revoked = true;

    // Within 30 seconds the cached claims still answer
    expect((await resolveUserFromToken(token, db, check))?.user.id).toBe(
      user.id,
    );
    expect(userinfoCalls).toBe(1);

    // Past 30 seconds the identity provider is asked again and refuses it
    setSystemTime(new Date(start + 31_000));

    expect(await resolveUserFromToken(token, db, check)).toBeNull();
    expect(userinfoCalls).toBe(2);
  });

  test("reports its claims as vouched for by the identity provider", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        sub: user.identityProviderId,
        email: user.email,
        azp: TEST_CLIENT,
      })) as unknown as typeof fetch;

    const resolved = await resolveUserFromToken(
      "opaque-claims-source",
      db,
      verify(),
    );

    expect(resolved?.claimsSource).toBe("identity");
  });

  test("stores the person's Omni name and photo, refreshed on each sign-in", async () => {
    let written: Record<string, unknown> | undefined;
    let refreshed: Record<string, unknown> | undefined;
    const capturing = withDeletedIdentityGuard({
      insert: () => ({
        values: (values: Record<string, unknown>) => {
          written = values;
          return {
            onConflictDoUpdate: ({ set }: { set: Record<string, unknown> }) => {
              refreshed = set;
              return { returning: async () => [user] };
            },
          };
        },
      }),
    }) as unknown as Parameters<typeof resolveUserFromToken>[1];

    globalThis.fetch = (async () =>
      Response.json({
        sub: user.identityProviderId,
        email: user.email,
        name: "Aurora Westbrook",
        preferred_username: "aurora",
        picture: "https://img.omni.dev/u/aurora.jpg",
        azp: TEST_CLIENT,
      })) as unknown as typeof fetch;

    await resolveUserFromToken("opaque-identity-refresh", capturing, verify());

    expect(written).toMatchObject({
      name: "Aurora Westbrook",
      username: "aurora",
      avatarUrl: "https://img.omni.dev/u/aurora.jpg",
    });
    expect(refreshed).toMatchObject({
      name: "Aurora Westbrook",
      avatarUrl: "https://img.omni.dev/u/aurora.jpg",
    });
  });

  test("signs in under a suffixed handle when another account still holds it", async () => {
    const attempts: { username: unknown; set: Record<string, unknown> }[] = [];
    const conflicting = withDeletedIdentityGuard({
      insert: () => ({
        values: (values: Record<string, unknown>) => ({
          onConflictDoUpdate: ({ set }: { set: Record<string, unknown> }) => ({
            returning: async () => {
              attempts.push({ username: values.username, set });
              if (values.username === "aurora") {
                throw Object.assign(new Error("duplicate key"), {
                  cause: { code: "23505", constraint: "user_username_unique" },
                });
              }
              return [{ ...user, username: values.username }];
            },
          }),
        }),
      }),
    }) as unknown as Parameters<typeof resolveUserFromToken>[1];
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    globalThis.fetch = (async () =>
      Response.json({
        sub: "idp-aurora-2",
        email: "aurora@example.com",
        preferred_username: "aurora",
        azp: TEST_CLIENT,
      })) as unknown as typeof fetch;

    const resolved = await resolveUserFromToken(
      "opaque-username-conflict",
      conflicting,
      verify(),
    );
    warn.mockRestore();

    expect(resolved?.user.username).toBe("aurora-idp-auro");
    // an existing account keeps its username rather than taking the fallback
    expect(attempts[1]?.set).not.toHaveProperty("username");
  });

  test("a changed handle never rewrites the username a sign-in finds", async () => {
    let refreshed: Record<string, unknown> | undefined;
    const existing = withDeletedIdentityGuard({
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: ({ set }: { set: Record<string, unknown> }) => {
            refreshed = set;
            return { returning: async () => [{ ...user, username: "old" }] };
          },
        }),
      }),
    }) as unknown as Parameters<typeof resolveUserFromToken>[1];

    globalThis.fetch = (async () =>
      Response.json({
        sub: "idp-renamed",
        email: "renamed@example.com",
        name: "New Name",
        preferred_username: "new-handle",
        azp: TEST_CLIENT,
      })) as unknown as typeof fetch;

    const resolved = await resolveUserFromToken(
      "opaque-handle-change",
      existing,
      verify(),
    );

    // The username is the storage path's owner segment, so it stays; the
    // display name still refreshes
    expect(refreshed).not.toHaveProperty("username");
    expect(refreshed).toMatchObject({ name: "New Name" });
    expect(resolved?.user.username).toBe("old");
  });

  test("does not retry a conflict that is not about the username", async () => {
    let tries = 0;
    const failing = withDeletedIdentityGuard({
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: () => ({
            returning: async () => {
              tries += 1;
              throw Object.assign(new Error("duplicate key"), {
                cause: { code: "23505", constraint: "user_email_unique" },
              });
            },
          }),
        }),
      }),
    }) as unknown as Parameters<typeof resolveUserFromToken>[1];

    globalThis.fetch = (async () =>
      Response.json({
        sub: "idp-aurora-3",
        email: "aurora@example.com",
        preferred_username: "aurora3",
        azp: TEST_CLIENT,
      })) as unknown as typeof fetch;

    const error = spyOn(console, "error").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    // An answer, not an outage: "try again" would never come true
    expect(
      await resolveUserFromToken("opaque-email-conflict", failing, verify()),
    ).toBeNull();
    error.mockRestore();
    warn.mockRestore();

    expect(tries).toBe(1);
  });

  test("refuses a token no provider could have issued without checking it", async () => {
    let checks = 0;
    const check = async () => {
      checks += 1;
      throw new TypeError("Header has an invalid value");
    };
    const error = spyOn(console, "error").mockImplementation(() => {});

    for (const token of ["pässwörd", "пароль", "密码", "two words", "a\nb"])
      expect(await resolveUserFromToken(token, db, check)).toBeNull();
    error.mockRestore();

    expect(checks).toBe(0);
  });
});

describe("userFromClaims", () => {
  test("falls back to the handle for the name, and to no photo", () => {
    expect(
      userFromClaims({
        sub: "idp-1",
        email: "a@example.com",
        preferred_username: "aurora",
        name: " ",
      }),
    ).toMatchObject({ name: "aurora", username: "aurora", avatarUrl: null });
  });

  test("never uses the email as the username when there is no handle", () => {
    for (const preferred_username of [undefined, "", "  "]) {
      expect(
        userFromClaims({
          sub: "0a1b2c3d-0000-4000-8000-000000000000",
          email: "a@example.com",
          preferred_username,
        }),
      ).toMatchObject({ name: "user-0a1b2c3d", username: "user-0a1b2c3d" });
    }
  });
});

describe("resolveUserFromToken token policy", () => {
  const ISSUER = "https://identity.omni.dev";
  const ARBOR = "https://api.arbor.omni.dev";
  const ARBOR_CLIENT = "arbor-app-client";
  const KEYSTONE = "https://api.keystone.omni.dev";
  const MCP = "https://mcp.runa.omni.dev";

  let privateKey: CryptoKey;
  let strangerKey: CryptoKey;
  let jwks: JWTVerifyGetKey;

  beforeAll(async () => {
    const pair = await generateKeyPair("EdDSA");
    privateKey = pair.privateKey;
    strangerKey = (await generateKeyPair("EdDSA")).privateKey;
    const jwk = {
      ...(await exportJWK(pair.publicKey)),
      kid: "k1",
      alg: "EdDSA",
    };
    jwks = createLocalJWKSet({ keys: [jwk] });
  });

  /** A token signed the way Gatekeeper signs one */
  const sign = (payload: JWTPayload, key: CryptoKey = privateKey) =>
    new SignJWT(payload)
      .setProtectedHeader({ alg: "EdDSA", kid: "k1" })
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(key);

  /** A Gatekeeper access token minted for `resource` */
  const accessToken = (
    resource: string,
    overrides: JWTPayload = {},
    key: CryptoKey = privateKey,
  ) =>
    sign(
      {
        iss: ISSUER,
        sub: user.identityProviderId,
        aud: [resource, `${ISSUER}/oauth2/userinfo`],
        azp: ARBOR_CLIENT,
        scope: "openid profile email",
        ...overrides,
      },
      key,
    );

  /** A Gatekeeper ID token: audience is the client id, no scope */
  const idToken = () =>
    sign({
      iss: ISSUER,
      sub: user.identityProviderId,
      aud: ARBOR_CLIENT,
      email: user.email,
    });

  type Userinfo = "ok" | "refused" | "down";

  /** Arbor's checks as configured from env, against a fake userinfo */
  const setup = (mode: string | undefined, userinfo: Userinfo = "ok") => {
    const calls: string[] = [];
    const warnings: string[] = [];
    let state = userinfo;
    const checks = createArborTokenChecks({
      authBaseUrl: ISSUER,
      audience: undefined,
      clientIds: ` ${ARBOR_CLIENT} , arbor-cli-client`,
      mode,
      jwks,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const token = String(headers.Authorization).replace("Bearer ", "");
        calls.push(token);
        if (state === "down") return new Response("", { status: 503 });
        if (state === "refused") return new Response("", { status: 401 });
        // An opaque token's issuing client travels in userinfo's `azp`
        const azp = token.startsWith("opaque-foreign")
          ? "keystone-client"
          : ARBOR_CLIENT;
        return Response.json({
          sub: user.identityProviderId,
          email: user.email,
          azp,
        });
      }) as typeof fetch,
      logger: { info: () => {}, warn: (message) => warnings.push(message) },
    });

    return {
      checks,
      calls,
      warnings,
      setUserinfo: (next: Userinfo) => {
        state = next;
      },
    };
  };

  const resolvedId = async (token: string, verify: (t: string) => unknown) =>
    (
      await resolveUserFromToken(
        token,
        db,
        verify as Parameters<typeof resolveUserFromToken>[2],
      )
    )?.user.id ?? null;

  for (const mode of ["log", "enforce"]) {
    test(`resolves a JWT minted for Arbor in ${mode} mode`, async () => {
      const { checks, calls, warnings } = setup(mode);
      const token = await accessToken(ARBOR);

      expect(await resolvedId(token, checks.verify)).toBe(user.id);
      expect(calls).toEqual([token]);
      expect(warnings).toEqual([]);
    });

    test(`resolves an opaque token from Arbor's own client in ${mode} mode`, async () => {
      const { checks, warnings } = setup(mode);

      expect(await resolvedId(`opaque-own-${mode}`, checks.verify)).toBe(
        user.id,
      );
      expect(warnings).toEqual([]);
    });

    test(`signs out a JWT signed by another key in ${mode} mode`, async () => {
      const { checks, calls } = setup(mode);

      expect(
        await resolvedId(
          await accessToken(ARBOR, {}, strangerKey),
          checks.verify,
        ),
      ).toBeNull();
      expect(calls).toEqual([]);
    });

    test(`signs out a token userinfo refuses in ${mode} mode`, async () => {
      const { checks } = setup(mode, "refused");

      expect(
        await resolvedId(await accessToken(ARBOR), checks.verify),
      ).toBeNull();
    });
  }

  for (const [label, audience] of [
    ["another API's", KEYSTONE],
    ["an MCP server's", MCP],
  ] as const) {
    test(`resolves ${label} JWT in log mode and warns with its aud and azp`, async () => {
      const { checks, warnings } = setup("log");
      const token = await accessToken(audience, { azp: "other-client" });

      expect(await resolvedId(token, checks.verify)).toBe(user.id);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("INVALID_TOKEN_AUDIENCE");
      expect(warnings[0]).toContain(audience);
      expect(warnings[0]).toContain("other-client");
      expect(warnings[0]).not.toContain(token);
    });

    test(`signs out ${label} JWT in enforce mode without asking userinfo`, async () => {
      const { checks, calls } = setup("enforce");

      expect(
        await resolvedId(await accessToken(audience), checks.verify),
      ).toBeNull();
      expect(calls).toEqual([]);
    });
  }

  test("signs out an ID token in enforce mode without asking userinfo", async () => {
    const { checks, calls } = setup("enforce");

    expect(await resolvedId(await idToken(), checks.verify)).toBeNull();
    expect(calls).toEqual([]);
  });

  test("leaves an ID token to userinfo in log mode, as before, and warns", async () => {
    const { checks, calls, warnings } = setup("log");

    expect(await resolvedId(await idToken(), checks.verify)).toBe(user.id);
    expect(calls).toHaveLength(1);
    expect(warnings).toHaveLength(1);
  });

  test("resolves an opaque token from another client in log mode and warns", async () => {
    const { checks, warnings } = setup("log");

    expect(await resolvedId("opaque-foreign-log", checks.verify)).toBe(user.id);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("INVALID_TOKEN_CLIENT");
    expect(warnings[0]).toContain("keystone-client");
  });

  test("signs out an opaque token from another client in enforce mode", async () => {
    const { checks } = setup("enforce");

    expect(
      await resolvedId("opaque-foreign-enforce", checks.verify),
    ).toBeNull();
  });

  test("defaults to log mode when AUTH_AUDIENCE_MODE is unset", async () => {
    const consoleWarn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { checks, warnings } = setup(undefined);

      expect(await resolvedId(await accessToken(KEYSTONE), checks.verify)).toBe(
        user.id,
      );
      expect(warnings).toHaveLength(1);
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining("AUTH_AUDIENCE_MODE not set"),
      );
    } finally {
      consoleWarn.mockRestore();
    }
  });

  test("serves a token's last verified claims through a userinfo outage", async () => {
    const { checks, setUserinfo } = setup("enforce");
    const token = await accessToken(ARBOR);
    const start = Date.now();

    expect(await resolvedId(token, checks.verify)).toBe(user.id);

    // Past the 30 second cache, userinfo is asked again and cannot answer
    setUserinfo("down");
    setSystemTime(new Date(start + 31_000));

    expect(await resolvedId(token, checks.verify)).toBe(user.id);
  });

  test("says so when userinfo cannot check a token, rather than refuse it", async () => {
    const { checks } = setup("enforce", "down");

    await expect(
      resolvedId(await accessToken(ARBOR), checks.verify),
    ).rejects.toBeInstanceOf(AuthUnavailableError);
  });

  test("checks a relayed member token against the product's pinned audience", async () => {
    const { checks } = setup("enforce");
    const halcyon = "https://api.halcyon.omni.dev";
    const relayed = checks.verifyRelayed(halcyon);

    expect(await resolvedId(await accessToken(halcyon), relayed)).toBe(user.id);
    expect(await resolvedId(await accessToken(KEYSTONE), relayed)).toBeNull();
  });

  test("checks a relayed member token by signature when the product pins no audience", async () => {
    const { checks, warnings } = setup("enforce");
    const relayed = checks.verifyRelayed(null);

    expect(
      await resolvedId(
        await accessToken(KEYSTONE, { azp: "keystone-client" }),
        relayed,
      ),
    ).toBe(user.id);
    expect(
      await resolvedId(await accessToken(KEYSTONE, {}, strangerKey), relayed),
    ).toBeNull();
    expect(await resolvedId(await idToken(), relayed)).toBeNull();
    expect(warnings.filter((w) => w.includes("(log mode, accepted)"))).toEqual(
      [],
    );
  });

  test("accepts a relayed opaque member token from another product's client in enforce mode", async () => {
    const { checks, warnings } = setup("enforce");

    // The relaying product's client issued it, never Arbor's
    expect(
      await resolvedId("opaque-foreign-relayed", checks.verifyRelayed(null)),
    ).toBe(user.id);
    expect(warnings.filter((w) => w.includes("AUTH_CLIENT_IDS"))).toEqual([]);
  });

  test("still signs out a relayed opaque token userinfo refuses", async () => {
    const { checks } = setup("enforce", "refused");

    expect(
      await resolvedId("opaque-refused-relayed", checks.verifyRelayed(null)),
    ).toBeNull();
  });

  test("signs out a JWT signed with another algorithm, even with a trusted key id", async () => {
    const { checks } = setup("enforce");
    const { privateKey: rsaKey } = await generateKeyPair("RS256");
    const token = await new SignJWT({
      iss: ISSUER,
      sub: user.identityProviderId,
      aud: ARBOR,
      azp: ARBOR_CLIENT,
      scope: "openid",
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(rsaKey);

    expect(await resolvedId(token, checks.verify)).toBeNull();
  });

  test("relayed member tokens follow log mode too, so log refuses no more than before", async () => {
    const { checks, warnings } = setup("log");

    expect(await resolvedId(await idToken(), checks.verifyRelayed(null))).toBe(
      user.id,
    );
    expect(
      await resolvedId(
        await accessToken(KEYSTONE, {}, strangerKey),
        checks.verifyRelayed(null),
      ),
    ).toBeNull();
    expect(
      warnings.filter((w) => w.includes("(log mode, accepted)")),
    ).toHaveLength(1);
  });
});
