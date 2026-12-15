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

  test("lists a user's workspaces with the service key", async () => {
    const { directory, requests } = directoryWith({
      "/list-objects": { body: { ids: ["idp-ws-1", "idp-ws-2"] } },
    });

    expect(await directory.workspacesOf("sub-1")).toEqual([
      "idp-ws-1",
      "idp-ws-2",
    ]);
    expect(requests[0]?.url).toBe("https://warden.test/list-objects");
    expect(requests[0]?.headers["x-service-key"]).toBe("arbor-service-key");
    expect(requests[0]?.body).toEqual({
      user: "user:sub-1",
      relation: "member",
      type: "organization",
    });
  });

  test("places the user at their highest role in each workspace", async () => {
    const { directory, requests } = directoryWith({
      "/check/batch": {
        body: {
          results: [
            // idp-owner: owner, admin
            { allowed: true },
            { allowed: true },
            // idp-admin: not owner, admin
            { allowed: false },
            { allowed: true },
            // idp-member: neither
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
    ]);

    expect([...roles]).toEqual([
      ["idp-owner", "owner"],
      ["idp-admin", "admin"],
      ["idp-member", "member"],
    ]);
    expect((requests[0]?.body as { checks?: unknown[] })?.checks?.[1]).toEqual({
      user: "user:sub-1",
      relation: "admin",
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
      "/list-objects": { status: 401, body: { error: "Unauthorized" } },
    });
    await expect(refused.directory.workspacesOf("sub-1")).rejects.toThrow(
      "401",
    );

    const malformed = directoryWith({
      "/list-objects": { body: { objects: ["organization:idp-ws-1"] } },
      "/check/batch": { body: { results: [{ allowed: true }] } },
    });
    await expect(malformed.directory.workspacesOf("sub-1")).rejects.toThrow(
      "unexpected body",
    );
    // one answer for two checks
    await expect(
      malformed.directory.rolesIn("sub-1", ["idp-ws-1"]),
    ).rejects.toThrow("unexpected body");
  });
});
