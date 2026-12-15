import { describe, expect, test } from "bun:test";

import { checkPermission } from "lib/authz";

import type { WardenCheckConfig } from "lib/authz";

interface SeenRequest {
  url: string;
  headers: Headers;
  body: unknown;
}

/** A Warden stand-in that records each request and answers with `respond` */
const fakeWarden = (respond: () => Response) => {
  const seen: SeenRequest[] = [];
  const fetchFn: NonNullable<WardenCheckConfig["fetchFn"]> = async (
    url,
    init,
  ) => {
    seen.push({
      url,
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body)),
    });
    return respond();
  };
  return { seen, fetchFn };
};

const allowed = (value: unknown) => () => Response.json({ allowed: value });

/** A fresh subject per test, so the module's answer cache never carries over */
const subject = () => `gk-${crypto.randomUUID()}`;

describe("checkPermission", () => {
  test("asks Warden as Arbor's service, about the Gatekeeper subject", async () => {
    const warden = fakeWarden(allowed(true));
    const sub = subject();

    const result = await checkPermission(
      sub,
      "organization",
      "gk-org",
      "admin",
      undefined,
      {
        apiUrl: "https://warden.test/",
        serviceKey: "svc-key",
        fetchFn: warden.fetchFn,
      },
    );

    expect(result).toBe(true);
    expect(warden.seen).toHaveLength(1);
    expect(warden.seen[0]?.url).toBe("https://warden.test/check");
    expect(warden.seen[0]?.headers.get("x-service-key")).toBe("svc-key");
    expect(warden.seen[0]?.body).toEqual({
      user: `user:${sub}`,
      relation: "admin",
      object: "organization:gk-org",
    });
  });

  test("returns Warden's refusal", async () => {
    const warden = fakeWarden(allowed(false));

    expect(
      await checkPermission(
        subject(),
        "organization",
        "gk-org",
        "owner",
        undefined,
        {
          apiUrl: "https://warden.test",
          serviceKey: "svc-key",
          fetchFn: warden.fetchFn,
        },
      ),
    ).toBe(false);
  });

  test("is null, without asking, when Warden has no URL or no service key", async () => {
    const warden = fakeWarden(allowed(true));

    for (const config of [
      { apiUrl: undefined, serviceKey: "svc-key" },
      { apiUrl: "https://warden.test", serviceKey: undefined },
      { apiUrl: "https://warden.test", serviceKey: "" },
    ]) {
      expect(
        await checkPermission(
          subject(),
          "organization",
          "gk-org",
          "admin",
          undefined,
          {
            ...config,
            fetchFn: warden.fetchFn,
          },
        ),
      ).toBeNull();
    }
    expect(warden.seen).toHaveLength(0);
  });

  test("throws when Warden refuses the request itself", async () => {
    const warden = fakeWarden(() => new Response("{}", { status: 401 }));

    await expect(
      checkPermission(subject(), "organization", "gk-org", "admin", undefined, {
        apiUrl: "https://warden.test",
        serviceKey: "wrong-key",
        fetchFn: warden.fetchFn,
      }),
    ).rejects.toThrow("401");
  });

  test("throws when Warden answers without a decision", async () => {
    const warden = fakeWarden(() => Response.json({ resolution: "?" }));

    await expect(
      checkPermission(subject(), "organization", "gk-org", "admin", undefined, {
        apiUrl: "https://warden.test",
        serviceKey: "svc-key",
        fetchFn: warden.fetchFn,
      }),
    ).rejects.toThrow("without a decision");
  });

  test("answers a repeat within the request from its cache", async () => {
    const warden = fakeWarden(allowed(true));
    const sub = subject();
    const requestCache = new Map<string, boolean>();
    const config = {
      apiUrl: "https://warden.test",
      serviceKey: "svc-key",
      fetchFn: warden.fetchFn,
    };

    await checkPermission(
      sub,
      "organization",
      "gk-org",
      "admin",
      requestCache,
      config,
    );
    await checkPermission(
      sub,
      "organization",
      "gk-org",
      "admin",
      requestCache,
      config,
    );

    expect(warden.seen).toHaveLength(1);
  });
});
