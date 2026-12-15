import { describe, expect, test } from "bun:test";

import { checkPermission } from "lib/authz";
import {
  mayChangeOrganization,
  patchDeletesOrganization,
} from "./organizationChange";

import type { OrganizationChange } from "./organizationChange";

type Role = "owner" | "admin" | "member";

const ORG_ROW = "11111111-1111-4111-8111-111111111111";
const SERVICE_KEY = "svc-key";

type OrganizationRow = { idpOrganizationId: string; deletedAt: Date | null };

/** A db holding just the organization row the decision looks up, or none */
const db = (row: OrganizationRow | undefined) => ({
  query: {
    organizationTable: {
      findFirst: async () => row,
    },
  },
});

const live = (idpOrganizationId: string) =>
  db({ idpOrganizationId, deletedAt: null });

/**
 * Warden as Gatekeeper fills it: one role tuple per member, where an owner
 * also holds admin and member, and an admin also holds member. Refuses a
 * request without Arbor's service key, as the real one does
 */
const wardenWith = (tuples: Record<string, Role>) => {
  const implied: Record<Role, Role[]> = {
    owner: ["owner", "admin", "member"],
    admin: ["admin", "member"],
    member: ["member"],
  };
  const seen: Array<{ user: string; relation: string; object: string }> = [];

  const fetchFn = async (_url: string, init: RequestInit) => {
    if (new Headers(init.headers).get("x-service-key") !== SERVICE_KEY) {
      return new Response("{}", { status: 401 });
    }
    const body = JSON.parse(String(init.body)) as (typeof seen)[number];
    seen.push(body);
    const role = tuples[`${body.user}|${body.object}`];
    return Response.json({
      allowed: !!role && implied[role].includes(body.relation as Role),
    });
  };

  const check: typeof checkPermission = (subject, type, id, relation) =>
    // No shared caches between cases: every decision reaches the fake
    checkPermission(subject, type, id, relation, undefined, {
      apiUrl: "https://warden.test",
      serviceKey: SERVICE_KEY,
      fetchFn,
    });

  return { check, seen };
};

/** A fresh workspace id per case, so the module's answer cache never carries over */
const workspace = () => `gk-org-${crypto.randomUUID()}`;

describe("mayChangeOrganization against Warden", () => {
  const decide = (
    tuples: (org: string) => Record<string, Role>,
    sub: string,
    change: OrganizationChange,
    row: (org: string) => OrganizationRow | undefined = (org) => ({
      idpOrganizationId: org,
      deletedAt: null,
    }),
  ) => {
    const org = workspace();
    const warden = wardenWith(tuples(org));
    return mayChangeOrganization({
      db: db(row(org)),
      observer: { identityProviderId: sub },
      organizations: [],
      organizationId: ORG_ROW,
      change,
      check: warden.check,
    }).then((allowed) => ({ allowed, seen: warden.seen, org }));
  };

  const roles = (org: string): Record<string, Role> => ({
    [`user:gk-owner|organization:${org}`]: "owner",
    [`user:gk-admin|organization:${org}`]: "admin",
    [`user:gk-member|organization:${org}`]: "member",
  });

  test("an owner may update and delete", async () => {
    expect((await decide(roles, "gk-owner", "update")).allowed).toBe(true);
    expect((await decide(roles, "gk-owner", "delete")).allowed).toBe(true);
  });

  test("an admin may update but not delete", async () => {
    expect((await decide(roles, "gk-admin", "update")).allowed).toBe(true);
    expect((await decide(roles, "gk-admin", "delete")).allowed).toBe(false);
  });

  test("a plain member and an outsider may do neither", async () => {
    for (const sub of ["gk-member", "gk-stranger"]) {
      expect((await decide(roles, sub, "update")).allowed).toBe(false);
      expect((await decide(roles, sub, "delete")).allowed).toBe(false);
    }
  });

  test("asks about the Gatekeeper subject and the workspace's identity-provider id", async () => {
    const { seen, org } = await decide(roles, "gk-admin", "update");

    expect(seen).toEqual([
      {
        user: "user:gk-admin",
        relation: "admin",
        object: `organization:${org}`,
      },
    ]);

    const deletion = await decide(roles, "gk-owner", "delete");
    expect(deletion.seen[0]?.relation).toBe("owner");
  });

  test("an owner of another workspace is refused", async () => {
    const elsewhere = () => ({
      "user:gk-owner|organization:gk-org-elsewhere": "owner" as const,
    });

    expect((await decide(elsewhere, "gk-owner", "update")).allowed).toBe(false);
  });

  test("a missing or deleted organization is refused without asking", async () => {
    const missing = await decide(roles, "gk-owner", "update", () => undefined);
    const deleted = await decide(roles, "gk-owner", "delete", (org) => ({
      idpOrganizationId: org,
      deletedAt: new Date(),
    }));

    expect(missing).toMatchObject({ allowed: false, seen: [] });
    expect(deleted).toMatchObject({ allowed: false, seen: [] });
  });

  test("a caller without a Gatekeeper id is refused without asking", async () => {
    const warden = wardenWith({});

    for (const observer of [null, { identityProviderId: null }, {}]) {
      expect(
        await mayChangeOrganization({
          db: live(workspace()),
          observer,
          organizations: [{ id: "gk-org", roles: ["owner"] }],
          organizationId: ORG_ROW,
          change: "update",
          check: warden.check,
        }),
      ).toBe(false);
    }
    expect(warden.seen).toHaveLength(0);
  });

  test("a Warden failure refuses, even for a claimed owner", async () => {
    const org = workspace();
    const failing: typeof checkPermission = async () => {
      throw new Error("AuthZ check failed: 503");
    };

    expect(
      await mayChangeOrganization({
        db: live(org),
        observer: { identityProviderId: "gk-owner" },
        organizations: [{ id: org, roles: ["owner"] }],
        organizationId: ORG_ROW,
        change: "update",
        check: failing,
      }),
    ).toBe(false);
  });
});

describe("mayChangeOrganization without Warden configured", () => {
  const unconfigured: typeof checkPermission = async () => null;

  const decide = (claimRoles: string[] | null, change: OrganizationChange) => {
    const org = workspace();
    return mayChangeOrganization({
      db: live(org),
      observer: { identityProviderId: "gk-caller" },
      organizations: claimRoles
        ? [
            { id: "gk-org-other", roles: ["owner"] },
            { id: org, roles: claimRoles },
          ]
        : [{ id: "gk-org-other", roles: ["owner"] }],
      organizationId: ORG_ROW,
      change,
      check: unconfigured,
    });
  };

  test("falls back to the session's claims for the workspace", async () => {
    expect(await decide(["owner"], "delete")).toBe(true);
    expect(await decide(["owner"], "update")).toBe(true);
    expect(await decide(["admin"], "update")).toBe(true);
    expect(await decide(["admin"], "delete")).toBe(false);
    expect(await decide(["member"], "update")).toBe(false);
    expect(await decide(null, "update")).toBe(false);
  });
});

describe("patchDeletesOrganization", () => {
  test("a patch setting or clearing the deletion marker is a deletion", () => {
    expect(
      patchDeletesOrganization({ deletedAt: "2026-12-14T00:00:00Z" }),
    ).toBe(true);
    expect(patchDeletesOrganization({ deletionReason: "spam" })).toBe(true);
    expect(patchDeletesOrganization({ name: "x", deletedAt: null })).toBe(true);
  });

  test("any other patch is an update", () => {
    expect(patchDeletesOrganization({ name: "Renamed" })).toBe(false);
    expect(patchDeletesOrganization({})).toBe(false);
    expect(patchDeletesOrganization(null)).toBe(false);
    expect(patchDeletesOrganization(undefined)).toBe(false);
  });
});
