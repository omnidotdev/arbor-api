import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";

// Captured before any mock.module call below (so it is always the real,
// unmocked module): every scenario spreads this and overrides only
// IDP_WEBHOOK_SECRET, so a fresh cache-busted import of ./webhooks (or any
// other consumer of lib/config/env.config resolved after these tests run)
// still finds every other real export rather than a SyntaxError for a name
// missing from a partial mock
import * as realEnvConfig from "lib/config/env.config";

import type {
  createIdpWebhook as CreateIdpWebhook,
  IdpWebhookOptions,
} from "./webhooks";

/**
 * IDP webhook tests: the fail-closed signature-verification gate.
 *
 * organization.deleted and user.deleted reach destructive writes (a workspace
 * purge and an account removal), so an unverifiable request must never be
 * treated as consumed.
 *
 * Each scenario re-mocks lib/config/env.config immediately before a
 * cache-busted re-import of ./webhooks. Bun's module registry is process-wide:
 * once a module is evaluated, its top-level `import { IDP_WEBHOOK_SECRET }`
 * binding is frozen for the rest of the process, so a second import of the
 * same specifier (even after reassigning process.env or re-mocking the config
 * module) would keep observing the first-evaluated value. The `?case=` query
 * suffix forces Bun to evaluate a genuinely fresh module instance per
 * scenario, so each one observes the mock.module value set just before it.
 */

const SECRET = "test-idp-secret";
/** Gatekeeper user ids are UUIDs */
const USER_ID = "5d2a4f9e-1c3b-4a7d-9e8f-0a1b2c3d4e5f";
const sign = (body: string) =>
  createHmac("sha256", SECRET).update(body).digest("hex");

// Chainable Drizzle query builder stub, recording every mutating call so a
// rejected request can be asserted to have touched nothing
const dbCalls: { update: unknown[]; delete: unknown[] } = {
  update: [],
  delete: [],
};

mock.module("lib/db/db", () => ({
  dbPool: {
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => ({
          returning: () => {
            dbCalls.update.push({ table, values });
            return Promise.resolve([{ id: "org_1" }]);
          },
        }),
      }),
    }),
    delete: (table: unknown) => ({
      where: () => ({
        returning: () => {
          dbCalls.delete.push({ table });
          return Promise.resolve([{ id: "user_1" }]);
        },
      }),
    }),
    // Subqueries naming a workspace or member by identity-provider id
    select: () => ({ from: () => ({ where: () => ({}) }) }),
  },
}));

const deletedOrgEvent = {
  eventType: "organization.deleted",
  organizationId: "org_1",
  deletedAt: new Date().toISOString(),
  timestamp: new Date().toISOString(),
};

const request = (body: unknown, signature?: string) =>
  new Request("http://localhost/idp", {
    method: "POST",
    headers: {
      ...(signature !== undefined ? { "x-idp-signature": signature } : {}),
      "x-idp-event": "organization.deleted",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

afterEach(() => {
  dbCalls.update = [];
  dbCalls.delete = [];
});

/**
 * Cache-busting re-import of ./webhooks. Interpolating into the template
 * literal (rather than a plain string) keeps the specifier non-literal, so
 * tsc does not attempt to statically resolve a module path that only Bun's
 * runtime import understands (mirrors lib/entitlements/index.test.ts).
 */
const importWebhooks = (scenario: string) =>
  import(`./webhooks?case=${scenario}`);

describe("idp webhook", () => {
  test("rejects with 503 and does not mutate state when the secret is not configured", async () => {
    mock.module("lib/config/env.config", () => ({
      ...realEnvConfig,
      IDP_WEBHOOK_SECRET: undefined,
    }));
    const { default: idpWebhook } = await importWebhooks("unconfigured");

    // A well-formed signature header is present; without a configured secret
    // it still cannot be verified and must be rejected
    const res = await idpWebhook.handle(
      request(deletedOrgEvent, "a".repeat(64)),
    );

    expect(res.status).toBe(503);
    expect(dbCalls.update).toHaveLength(0);
    expect(dbCalls.delete).toHaveLength(0);
  });

  test("rejects a missing signature with 401 when configured", async () => {
    mock.module("lib/config/env.config", () => ({
      ...realEnvConfig,
      IDP_WEBHOOK_SECRET: SECRET,
    }));
    const { default: idpWebhook } = await importWebhooks("missing-signature");

    const res = await idpWebhook.handle(request(deletedOrgEvent, undefined));

    expect(res.status).toBe(401);
    expect(dbCalls.update).toHaveLength(0);
  });

  test("rejects a wrong signature with 401 and does not mutate state when configured", async () => {
    mock.module("lib/config/env.config", () => ({
      ...realEnvConfig,
      IDP_WEBHOOK_SECRET: SECRET,
    }));
    const { default: idpWebhook } = await importWebhooks("wrong-signature");

    const res = await idpWebhook.handle(
      request(deletedOrgEvent, "0".repeat(64)),
    );

    expect(res.status).toBe(401);
    expect(dbCalls.update).toHaveLength(0);
  });

  test("a member.removed event drops that membership and logs a receipt", async () => {
    mock.module("lib/config/env.config", () => ({
      ...realEnvConfig,
      IDP_WEBHOOK_SECRET: SECRET,
    }));
    const { default: idpWebhook } = await importWebhooks("member-removed");
    const info = spyOn(console, "info").mockImplementation(() => {});

    try {
      const removedAt = new Date(Date.now() - 60_000).toISOString();
      const body = JSON.stringify({
        eventType: "member.removed",
        organizationId: "idp_org_1",
        userId: USER_ID,
        timestamp: removedAt,
      });
      const res = await idpWebhook.handle(
        new Request("http://localhost/idp", {
          method: "POST",
          headers: {
            "x-idp-signature": sign(body),
            "content-type": "application/json",
          },
          body,
        }),
      );

      expect(res.status).toBe(200);
      expect(dbCalls.update).toHaveLength(0);
      expect(dbCalls.delete).toHaveLength(1);
      const receipt = info.mock.calls
        .map(([line]) => {
          try {
            return JSON.parse(String(line));
          } catch {
            return null;
          }
        })
        .find((entry) => entry?.type === "idp_webhook_processed");
      expect(receipt).toMatchObject({
        event: "member.removed",
        organizationId: "idp_org_1",
        userId: USER_ID,
        membershipsRemoved: 1,
        // ordered by when the removal happened, not when it arrived
        removedAt,
      });
    } finally {
      info.mockRestore();
    }
  });

  test("a member.removed event without a readable time is ordered at receipt", async () => {
    mock.module("lib/config/env.config", () => ({
      ...realEnvConfig,
      IDP_WEBHOOK_SECRET: SECRET,
    }));
    const { default: idpWebhook } = await importWebhooks(
      "member-removed-untimed",
    );
    const info = spyOn(console, "info").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    try {
      const before = Date.now();
      const body = JSON.stringify({
        eventType: "member.removed",
        organizationId: "idp_org_1",
        userId: USER_ID,
        timestamp: "not a time",
      });
      const res = await idpWebhook.handle(
        new Request("http://localhost/idp", {
          method: "POST",
          headers: {
            "x-idp-signature": sign(body),
            "content-type": "application/json",
          },
          body,
        }),
      );

      expect(res.status).toBe(200);
      expect(dbCalls.delete).toHaveLength(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        "without a readable time",
      );
      const receipt = info.mock.calls
        .map(([line]) => {
          try {
            return JSON.parse(String(line));
          } catch {
            return null;
          }
        })
        .find((entry) => entry?.type === "idp_webhook_processed");
      expect(Date.parse(receipt.removedAt)).toBeGreaterThanOrEqual(before);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  test("a member.removed event naming no workspace or member touches nothing", async () => {
    mock.module("lib/config/env.config", () => ({
      ...realEnvConfig,
      IDP_WEBHOOK_SECRET: SECRET,
    }));
    const { default: idpWebhook } = await importWebhooks("member-removed-bad");
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    try {
      for (const payload of [
        { organizationId: "idp_org_1" },
        { userId: USER_ID },
        { organizationId: "", userId: USER_ID },
      ]) {
        const body = JSON.stringify({
          eventType: "member.removed",
          ...payload,
        });
        const res = await idpWebhook.handle(
          new Request("http://localhost/idp", {
            method: "POST",
            headers: {
              "x-idp-signature": sign(body),
              "content-type": "application/json",
            },
            body,
          }),
        );
        expect(res.status).toBe(200);
      }
      expect(dbCalls.delete).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  describe("with injected handlers", () => {
    const noop = async () => {};
    const userResult = {
      deleted: 1,
      repositoriesDeleted: 2,
      workspaceRepositoriesKept: 1,
      storageDone: 3,
      storagePending: 0,
    };
    const workspaceResult = {
      deleted: 1,
      repositoriesDeleted: 3,
      storageDone: 2,
      storagePending: 1,
    };

    const signed = (payload: unknown, raw?: string) => {
      const body = raw ?? JSON.stringify(payload);
      return new Request("http://localhost/idp", {
        method: "POST",
        headers: {
          "x-idp-signature": sign(body),
          "content-type": "application/json",
        },
        body,
      });
    };

    const build = async (overrides: Partial<IdpWebhookOptions> = {}) => {
      mock.module("lib/config/env.config", () => ({
        ...realEnvConfig,
        IDP_WEBHOOK_SECRET: SECRET,
      }));
      const { createIdpWebhook } = await importWebhooks("injected");
      return (createIdpWebhook as typeof CreateIdpWebhook)({
        secret: SECRET,
        onOrganizationDeleted: async () => workspaceResult,
        onUserDeleted: async () => userResult,
        onMemberRemoved: noop,
        ...overrides,
      });
    };

    test("a validly signed organization.deleted deletes the workspace and logs a receipt", async () => {
      const deleted: string[] = [];
      const idpWebhook = await build({
        onOrganizationDeleted: async (organizationId) => {
          deleted.push(organizationId);
          return workspaceResult;
        },
      });
      const info = spyOn(console, "info").mockImplementation(() => {});

      try {
        const res = await idpWebhook.handle(
          signed({
            eventType: "organization.deleted",
            organizationId: "idp_org_1",
            timestamp: new Date().toISOString(),
          }),
        );

        expect(res.status).toBe(200);
        expect(deleted).toEqual(["idp_org_1"]);
        const receipt = info.mock.calls
          .map(([line]) => {
            try {
              return JSON.parse(String(line));
            } catch {
              return null;
            }
          })
          .find((entry) => entry?.type === "idp_webhook_processed");
        expect(receipt).toMatchObject({
          event: "organization.deleted",
          organizationId: "idp_org_1",
          organizationsDeleted: 1,
          repositoriesDeleted: 3,
          storageDone: 2,
          storagePending: 1,
        });
      } finally {
        info.mockRestore();
      }
    });

    test("logs a receipt line when a user.deleted event is processed", async () => {
      const deleted: string[] = [];
      const idpWebhook = await build({
        onUserDeleted: async (userId) => {
          deleted.push(userId);
          return userResult;
        },
      });
      const info = spyOn(console, "info").mockImplementation(() => {});

      try {
        const res = await idpWebhook.handle(
          signed({
            eventType: "user.deleted",
            userId: USER_ID,
            timestamp: new Date().toISOString(),
          }),
        );

        expect(res.status).toBe(200);
        expect(deleted).toEqual([USER_ID]);
        const receipt = info.mock.calls
          .map(([line]) => {
            try {
              return JSON.parse(String(line));
            } catch {
              return null;
            }
          })
          .find((entry) => entry?.type === "idp_webhook_processed");
        expect(receipt).toMatchObject({
          event: "user.deleted",
          userId: USER_ID,
          usersDeleted: 1,
          repositoriesDeleted: 2,
          workspaceRepositoriesKept: 1,
          storageDone: 3,
          storagePending: 0,
        });
        // Only opaque ids and counts, never PII
        expect(Object.keys(receipt).sort()).toEqual(
          [
            "event",
            "repositoriesDeleted",
            "storageDone",
            "storagePending",
            "timestamp",
            "type",
            "userId",
            "usersDeleted",
            "workspaceRepositoriesKept",
          ].sort(),
        );
      } finally {
        info.mockRestore();
      }
    });

    test("answers 400 to a body that is not JSON, and touches nothing", async () => {
      const deleted: string[] = [];
      const idpWebhook = await build({
        onUserDeleted: async (userId) => {
          deleted.push(userId);
          return userResult;
        },
      });

      for (const raw of [
        "{not json",
        "null",
        "42",
        "[]",
        JSON.stringify([{ eventType: "user.deleted", userId: USER_ID }]),
      ]) {
        const res = await idpWebhook.handle(signed(null, raw));
        expect(res.status).toBe(400);
      }
      expect(deleted).toHaveLength(0);
    });

    test("answers 400 to a deletion naming no workspace or account", async () => {
      const calls: string[] = [];
      const idpWebhook = await build({
        onOrganizationDeleted: async () => {
          calls.push("organization");
          return workspaceResult;
        },
        onUserDeleted: async () => {
          calls.push("user");
          return userResult;
        },
      });

      for (const payload of [
        { eventType: "organization.deleted" },
        { eventType: "organization.deleted", organizationId: "" },
        { eventType: "user.deleted" },
        { eventType: "user.deleted", userId: 7 },
        // Not a UUID: would fail the uuid column (22P02) and retry forever
        { eventType: "user.deleted", userId: "idp_user_1" },
        { eventType: "user.deleted", userId: `${USER_ID}x` },
      ]) {
        const res = await idpWebhook.handle(signed(payload));
        expect(res.status).toBe(400);
      }
      expect(calls).toHaveLength(0);
    });

    test("answers 400 to a member.removed naming a user id that is not one", async () => {
      const calls: unknown[] = [];
      const idpWebhook = await build({
        onMemberRemoved: async (payload) => {
          calls.push(payload);
        },
      });

      const res = await idpWebhook.handle(
        signed({
          eventType: "member.removed",
          organizationId: "idp_org_1",
          userId: "not-a-uuid",
        }),
      );

      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    test("a failed deletion answers 500 so it is retried, and logs no message", async () => {
      const secret = "row value that must not be logged";
      const idpWebhook = await build({
        onUserDeleted: async () => {
          throw new Error(secret, { cause: { code: "23503" } });
        },
      });
      const error = spyOn(console, "error").mockImplementation(() => {});

      try {
        const res = await idpWebhook.handle(
          signed({ eventType: "user.deleted", userId: USER_ID }),
        );

        expect(res.status).toBe(500);
        const logged = JSON.stringify(error.mock.calls);
        expect(logged).not.toContain(secret);
        expect(logged).toContain("23503");
        expect(logged).toContain("Error");
      } finally {
        error.mockRestore();
      }
    });
  });
});
