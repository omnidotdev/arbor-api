import { describe, expect, test } from "bun:test";

import { checkOrganizationInIdp } from "./backfillDeletedWorkspaces";

const answering = (respond: () => Response | Promise<Response>) =>
  (async () => respond()) as unknown as typeof fetch;

describe("checkOrganizationInIdp", () => {
  test("only a 404 counts as gone", async () => {
    const check = (status: number) =>
      checkOrganizationInIdp("idp-org-1", {
        baseUrl: "https://identity.test",
        fetch: answering(() => new Response(null, { status })),
      });

    expect(await check(404)).toBe("gone");
    expect(await check(200)).toBe("exists");
    for (const status of [401, 403, 410, 429, 500, 503])
      expect(await check(status)).toBe("unknown");
  });

  test("an unreachable identity provider is unknown, never gone", async () => {
    expect(
      await checkOrganizationInIdp("idp-org-1", {
        baseUrl: "https://identity.test",
        fetch: answering(() => {
          throw new Error("connect ECONNREFUSED");
        }),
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
          return new Response(null, { status: 404 });
        }),
      }),
    ).toBe("unknown");
    expect(asked).toBe(false);
  });

  test("asks about the organization by its encoded id", async () => {
    let url = "";
    await checkOrganizationInIdp("org/../x", {
      baseUrl: "https://identity.test",
      fetch: (async (input: string) => {
        url = input;
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch,
    });

    expect(url).toBe("https://identity.test/api/organization/org%2F..%2Fx");
  });
});
