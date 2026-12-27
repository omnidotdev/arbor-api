import { describe, expect, test } from "bun:test";

import {
  PRODUCTION_IDENTITY_URL,
  checkOrganizationInIdp,
  identityProviderRefusal,
} from "./backfillDeletedWorkspaces";

const answering = (respond: () => Response | Promise<Response>) =>
  (async () => respond()) as unknown as typeof fetch;

const check = (response: () => Response) =>
  checkOrganizationInIdp("idp-org-1", {
    baseUrl: PRODUCTION_IDENTITY_URL,
    fetch: answering(response),
  });

describe("checkOrganizationInIdp", () => {
  test("gone only on a 404 with Gatekeeper's own not-found body", async () => {
    expect(
      await check(() =>
        Response.json({ error: "Workspace not found" }, { status: 404 }),
      ),
    ).toBe("gone");

    // A wrong host or path answers 404 too, with some other body
    for (const response of [
      () => new Response(null, { status: 404 }),
      () => new Response("Not Found", { status: 404 }),
      () => Response.json({ error: "Not found" }, { status: 404 }),
    ])
      expect(await check(response)).toBe("unknown");
  });

  test("exists only on a 200 naming the same organization", async () => {
    expect(await check(() => Response.json({ id: "idp-org-1" }))).toBe(
      "exists",
    );
    expect(await check(() => Response.json({ id: "idp-org-2" }))).toBe(
      "unknown",
    );
    expect(await check(() => new Response("<html>"))).toBe("unknown");
  });

  test("any other status is unknown", async () => {
    for (const status of [401, 403, 410, 429, 500, 503])
      expect(await check(() => Response.json({ error: "x" }, { status }))).toBe(
        "unknown",
      );
  });

  test("an unreachable identity provider is unknown, never gone", async () => {
    expect(
      await check(() => {
        throw new Error("connect ECONNREFUSED");
      }),
    ).toBe("unknown");
  });

  test("with no identity provider configured, nothing is confirmed", async () => {
    let asked = false;
    expect(
      await checkOrganizationInIdp("idp-org-1", {
        baseUrl: undefined,
        fetch: answering(() => {
          asked = true;
          return Response.json(
            { error: "Workspace not found" },
            { status: 404 },
          );
        }),
      }),
    ).toBe("unknown");
    expect(asked).toBe(false);
  });

  test("asks about the organization by its encoded id", async () => {
    let url = "";
    await checkOrganizationInIdp("org/../x", {
      baseUrl: PRODUCTION_IDENTITY_URL,
      fetch: (async (input: string) => {
        url = input;
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch,
    });

    expect(url).toBe(
      `${PRODUCTION_IDENTITY_URL}/api/organization/org%2F..%2Fx`,
    );
  });
});

describe("identityProviderRefusal", () => {
  test("only the production Gatekeeper is trusted", () => {
    expect(identityProviderRefusal(PRODUCTION_IDENTITY_URL)).toBeNull();
    expect(identityProviderRefusal(`${PRODUCTION_IDENTITY_URL}/`)).toBeNull();
    for (const url of [
      undefined,
      "",
      "http://localhost:3000",
      "https://identity.example.com",
      "http://identity.omni.dev",
    ])
      expect(identityProviderRefusal(url)).not.toBeNull();
  });
});
