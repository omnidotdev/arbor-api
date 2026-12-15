import { describe, expect, test } from "bun:test";

import { createWardenDirectory } from "./workspaceDirectory";

/** A fetch stub answering each path from `answers`, recording every request */
const wardenStub = (
  answers: Record<string, { status?: number; body: unknown }>,
) => {
  const requests: Array<{
    url: string;
    headers: Record<string, string>;
    body: unknown;
  }> = [];
  const fetchFn = async (url: string, init: RequestInit) => {
    requests.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)),
    });
    const path = new URL(url).pathname;
    const answer = answers[path];
    if (!answer) throw new Error(`unexpected ${path}`);
    return new Response(JSON.stringify(answer.body), {
      status: answer.status ?? 200,
    });
  };
  return { fetchFn, requests };
};

const directoryWith = (answers: Parameters<typeof wardenStub>[0]) => {
  const { fetchFn, requests } = wardenStub(answers);
  const directory = createWardenDirectory({
    apiUrl: "https://warden.test/",
    serviceKey: "arbor-service-key",
    fetchFn,
  });
  if (!directory) throw new Error("expected a directory");
  return { directory, requests };
};

describe("createWardenDirectory", () => {
  test("is absent without Warden's address or Arbor's service key", () => {
    expect(
      createWardenDirectory({ apiUrl: undefined, serviceKey: "key" }),
    ).toBeNull();
    expect(
      createWardenDirectory({ apiUrl: "https://warden.test", serviceKey: "" }),
    ).toBeNull();
  });

  test("places the user at their highest role in each workspace, with the service key", async () => {
    const { directory, requests } = directoryWith({
      "/check/batch": {
        body: {
          results: [
            // idp-owner: owner, admin, member
            { allowed: true },
            { allowed: true },
            { allowed: true },
            // idp-admin: not owner, admin, member
            { allowed: false },
            { allowed: true },
            { allowed: true },
            // idp-member: member only
            { allowed: false },
            { allowed: false },
            { allowed: true },
            // idp-left: nothing
            { allowed: false },
            { allowed: false },
            { allowed: false },
          ],
        },
      },
    });

    const roles = await directory.rolesIn("sub-1", [
      "idp-owner",
      "idp-admin",
      "idp-member",
      "idp-left",
    ]);

    expect([...roles]).toEqual([
      ["idp-owner", "owner"],
      ["idp-admin", "admin"],
      ["idp-member", "member"],
    ]);
    expect(requests[0]?.url).toBe("https://warden.test/check/batch");
    expect(requests[0]?.headers["x-service-key"]).toBe("arbor-service-key");
    const checks = (requests[0]?.body as { checks?: unknown[] })?.checks;
    expect(checks).toHaveLength(12);
    expect(checks?.[2]).toEqual({
      user: "user:sub-1",
      relation: "member",
      object: "organization:idp-owner",
    });
  });

  test("asks nothing for no workspaces", async () => {
    const { directory, requests } = directoryWith({});
    expect((await directory.rolesIn("sub-1", [])).size).toBe(0);
    expect(requests).toHaveLength(0);
  });

  test("throws rather than answer for a refusal or an unexpected body", async () => {
    const refused = directoryWith({
      "/check/batch": { status: 401, body: { error: "Unauthorized" } },
    });
    await expect(
      refused.directory.rolesIn("sub-1", ["idp-ws-1"]),
    ).rejects.toThrow("401");

    // one answer for three checks
    const short = directoryWith({
      "/check/batch": { body: { results: [{ allowed: true }] } },
    });
    await expect(
      short.directory.rolesIn("sub-1", ["idp-ws-1"]),
    ).rejects.toThrow("unexpected body");

    // a check without a decision is an error, not a "no"
    const undecided = directoryWith({
      "/check/batch": {
        body: { results: [{ allowed: false }, {}, { allowed: true }] },
      },
    });
    await expect(
      undecided.directory.rolesIn("sub-1", ["idp-ws-1"]),
    ).rejects.toThrow("without a decision");
  });

  test("stops asking a failing Warden for a while, failing fast instead", async () => {
    const { directory, requests } = directoryWith({
      "/check/batch": { status: 503, body: {} },
    });

    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(directory.rolesIn("sub-1", ["idp-ws-1"])).rejects.toThrow(
        "503",
      );
    }
    expect(requests).toHaveLength(5);

    // The circuit is open: refused without another request
    await expect(directory.rolesIn("sub-1", ["idp-ws-1"])).rejects.toThrow(
      "circuit open",
    );
    expect(requests).toHaveLength(5);
  });
});
