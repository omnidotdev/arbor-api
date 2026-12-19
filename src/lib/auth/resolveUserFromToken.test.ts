import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import { createAccessTokenCheck } from "./accessToken";
import { resolveUserFromToken, userFromClaims } from "./resolveUserFromToken";

import type { SelectUser } from "lib/db/schema";

const user = {
  id: "user-1",
  identityProviderId: "idp-1",
  name: "Test User",
  username: "test",
  email: "test@example.com",
} as SelectUser;

/** Stub db whose user upsert resolves to the test user */
const db = {
  insert: () => ({
    values: () => ({
      onConflictDoUpdate: () => ({ returning: async () => [user] }),
    }),
  }),
} as unknown as Parameters<typeof resolveUserFromToken>[1];

const originalFetch = globalThis.fetch;

/** Arbor's token check against a test identity provider, reading `globalThis.fetch` */
const verify = () => {
  const check = createAccessTokenCheck({
    authBaseUrl: "https://identity.test",
    audience: ["https://api.arbor.test"],
    mode: "enforce",
    fetch: ((...args: Parameters<typeof fetch>) =>
      globalThis.fetch(...args)) as typeof fetch,
  });

  return (token: string) => check.verify(token);
};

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

      return Response.json({ sub: user.identityProviderId, email: user.email });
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
    const capturing = {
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
    } as unknown as Parameters<typeof resolveUserFromToken>[1];

    globalThis.fetch = (async () =>
      Response.json({
        sub: user.identityProviderId,
        email: user.email,
        name: "Aurora Westbrook",
        preferred_username: "aurora",
        picture: "https://img.omni.dev/u/aurora.jpg",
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

  test("uses the email when there is no handle", () => {
    expect(
      userFromClaims({ sub: "idp-1", email: "a@example.com" }),
    ).toMatchObject({ name: "a@example.com", username: "a@example.com" });
  });
});
