import { beforeEach, describe, expect, mock, test } from "bun:test";

import type { EntitlementsResponse } from "@omnidotdev/providers/billing";

/**
 * Graph-capability entitlement tests.
 *
 * Focus: `requireGraphLevel` is the gate every graph plugin (blast radius, and
 * any future org-wide polyrepo surface) calls. It must throw a client-visible
 * GraphQLError with a stable `GRAPH_TIER_REQUIRED` code when an organization is
 * below the required graph_level, pass at or above it, honour bypass orgs, and
 * fall back to the free tier when Aether is unavailable (self-hosted) or the
 * repository is personal (no organization to bill).
 *
 * `lib/providers` is stubbed so the billing provider returns a controllable
 * entitlements response. The entitlements module is imported with a query suffix
 * so it resolves the REAL module even though another test file registers a
 * global `mock.module("lib/entitlements", ...)` (Bun module mocks are global and
 * persist across files in a single run).
 */

let entitlementsResponse: EntitlementsResponse | null = null;
// Per-entity overrides, keyed by the id passed to getEntitlements. Lets a test
// give different organizations different tiers (needed to prove
// getUserMaxGraphLevel takes the MAX across a user's orgs). Falls back to the
// shared entitlementsResponse for any id not in the map.
let entitlementsByEntity: Record<string, EntitlementsResponse | null> = {};
// When set, every plan lookup fails with this reason (Aether unreachable,
// erroring, or refusing the service key), whatever plan is configured above
let lookupFailure: string | null = null;

// Bun module mocks are process-wide and outlive this file, so every stub
// carries the real module's other exports: a later file importing any of
// them still links. Loaded cache-busted so it is the real module even when
// another file mocked the specifier first
const realProviders: typeof import("lib/providers") = await import(
  `../providers/index.ts?real=${"entitlements-index"}`
);

mock.module("lib/providers", () => ({
  ...realProviders,
  default: { emit: async () => {} },
  billing: {
    getEntitlementsResult: async (_entityType: string, entityId: string) => {
      if (lookupFailure) return { status: "unavailable", error: lookupFailure };

      const data =
        entityId in entitlementsByEntity
          ? entitlementsByEntity[entityId]
          : entitlementsResponse;

      return data ? { status: "success", data } : { status: "not_found" };
    },
  },
}));

const importEntitlements = () =>
  import(`./index?real=${Math.random().toString(36).slice(2)}`);

/** Build an entitlements response carrying a plan tier. */
const withTier = (tier: string): EntitlementsResponse =>
  ({ entitlements: [{ featureKey: "tier", value: tier }] }) as never;

/** Build an entitlements response carrying an explicit graph_level. */
const withGraphLevel = (level: number): EntitlementsResponse =>
  ({
    entitlements: [{ featureKey: "graph_level", value: String(level) }],
  }) as never;

beforeEach(() => {
  // Default: no billing account / Aether unavailable -> free tier
  entitlementsResponse = null;
  entitlementsByEntity = {};
  lookupFailure = null;
});

/**
 * Fake db exposing only the org-membership query getUserMaxGraphLevel needs, so
 * the resolution can be tested without a live database. Returns the configured
 * organization ids as the user's memberships regardless of the where clause.
 */
const dbWithMemberships = (organizationIds: string[]) =>
  ({
    query: {
      organizationMemberTable: {
        findMany: async () =>
          organizationIds.map((organizationId) => ({ organizationId })),
      },
    },
  }) as never;

describe("getOrganizationGraphLevel", () => {
  test("maps the pro tier to the org-wide graph level (1)", async () => {
    const { getOrganizationGraphLevel } = await importEntitlements();
    entitlementsResponse = withTier("pro");
    expect(await getOrganizationGraphLevel("org-1")).toBe(1);
  });

  test("maps the team tier to the blast-radius level (2)", async () => {
    const { getOrganizationGraphLevel } = await importEntitlements();
    entitlementsResponse = withTier("team");
    expect(await getOrganizationGraphLevel("org-1")).toBe(2);
  });

  test("prefers an explicit graph_level entitlement over the tier map", async () => {
    const { getOrganizationGraphLevel } = await importEntitlements();
    entitlementsResponse = withGraphLevel(2);
    expect(await getOrganizationGraphLevel("org-1")).toBe(2);
  });

  test("reads the numeric graph_level Aether sends", async () => {
    const { getOrganizationGraphLevel } = await importEntitlements();
    entitlementsResponse = {
      entitlements: [{ featureKey: "graph_level", value: 1 }],
    } as never;
    expect(await getOrganizationGraphLevel("org-1")).toBe(1);
  });

  test("falls back to the tier level on an unusable graph_level", async () => {
    const { getOrganizationGraphLevel } = await importEntitlements();
    entitlementsResponse = {
      entitlements: [
        { featureKey: "tier", value: "pro" },
        { featureKey: "graph_level", value: "" },
      ],
    } as never;
    expect(await getOrganizationGraphLevel("org-1")).toBe(1);
  });

  test("falls back to the free level (0) when Aether is unavailable", async () => {
    const { getOrganizationGraphLevel } = await importEntitlements();
    entitlementsResponse = null;
    expect(await getOrganizationGraphLevel("org-1")).toBe(0);
  });

  test("grants the highest level to a bypass organization", async () => {
    const { getOrganizationGraphLevel } = await importEntitlements();
    entitlementsResponse = null;
    expect(await getOrganizationGraphLevel("org-omni", ["org-omni"])).toBe(2);
  });
});

describe("requireGraphLevel", () => {
  test("throws GRAPH_TIER_REQUIRED with a Pro message below the org level (1)", async () => {
    const { requireGraphLevel } = await importEntitlements();
    entitlementsResponse = null; // free tier, level 0

    await expect(requireGraphLevel("org-1", 1)).rejects.toThrow(
      "This feature is available on the Pro plan",
    );

    try {
      await requireGraphLevel("org-1", 1);
      throw new Error("expected requireGraphLevel to throw");
    } catch (error: any) {
      expect(error.extensions?.code).toBe("GRAPH_TIER_REQUIRED");
      expect(error.extensions?.requiredLevel).toBe(1);
    }
  });

  test("throws a Team message below the blast-radius level (2)", async () => {
    const { requireGraphLevel } = await importEntitlements();
    entitlementsResponse = null; // free tier, level 0

    try {
      await requireGraphLevel("org-1", 2);
      throw new Error("expected requireGraphLevel to throw");
    } catch (error: any) {
      expect(error.message).toBe("This feature is available on the Team plan");
      expect(error.extensions?.code).toBe("GRAPH_TIER_REQUIRED");
      expect(error.extensions?.requiredLevel).toBe(2);
    }
  });

  test("passes when the org is at the required level", async () => {
    const { requireGraphLevel } = await importEntitlements();
    entitlementsResponse = withGraphLevel(2);
    await expect(requireGraphLevel("org-1", 2)).resolves.toBeUndefined();
  });

  test("passes when the org is above the required level", async () => {
    const { requireGraphLevel } = await importEntitlements();
    entitlementsResponse = withGraphLevel(2);
    await expect(requireGraphLevel("org-1", 1)).resolves.toBeUndefined();
  });

  test("passes for a bypass organization regardless of tier", async () => {
    const { requireGraphLevel } = await importEntitlements();
    entitlementsResponse = null; // free tier, but bypassed
    await expect(
      requireGraphLevel("org-omni", 2, ["org-omni"]),
    ).resolves.toBeUndefined();
  });

  test("denies a paid capability on a personal repository (null organization)", async () => {
    const { requireGraphLevel } = await importEntitlements();
    // A personal repo has no organization to bill -> free tier -> denied
    await expect(requireGraphLevel(null, 2)).rejects.toThrow(
      "This feature is available on the Team plan",
    );
  });

  test("allows the free per-repo graph (level 0) on a personal repository", async () => {
    const { requireGraphLevel } = await importEntitlements();
    await expect(requireGraphLevel(null, 0)).resolves.toBeUndefined();
  });

  test("denies blast radius when Aether is unavailable (self-hosted, free)", async () => {
    const { requireGraphLevel } = await importEntitlements();
    entitlementsResponse = null;
    try {
      await requireGraphLevel("org-1", 2);
      throw new Error("expected requireGraphLevel to throw");
    } catch (error: any) {
      expect(error.extensions?.code).toBe("GRAPH_TIER_REQUIRED");
    }
  });
});

/**
 * A user's graph capability is the highest graph_level across the organizations
 * they belong to. This is what lets a paying customer keep the org-wide polyrepo
 * graph and blast radius on a personal repository (which has no owning org to
 * bill), without giving the paid feature away to free users.
 */
describe("getUserMaxGraphLevel", () => {
  test("takes the highest graph level across the user's organizations", async () => {
    const { getUserMaxGraphLevel } = await importEntitlements();
    entitlementsByEntity = {
      "org-free": null, // level 0
      "org-team": withTier("team"), // level 2
    };
    expect(
      await getUserMaxGraphLevel(
        "user-1",
        dbWithMemberships(["org-free", "org-team"]),
      ),
    ).toBe(2);
  });

  test("resolves to the free level (0) for a user in no organizations", async () => {
    const { getUserMaxGraphLevel } = await importEntitlements();
    expect(await getUserMaxGraphLevel("user-1", dbWithMemberships([]))).toBe(0);
  });

  test("resolves to the free level (0) when every organization is free", async () => {
    const { getUserMaxGraphLevel } = await importEntitlements();
    entitlementsByEntity = { "org-a": null, "org-b": null };
    expect(
      await getUserMaxGraphLevel(
        "user-1",
        dbWithMemberships(["org-a", "org-b"]),
      ),
    ).toBe(0);
  });

  test("honours bypass organizations, granting the highest level", async () => {
    const { getUserMaxGraphLevel } = await importEntitlements();
    expect(
      await getUserMaxGraphLevel("user-1", dbWithMemberships(["org-omni"]), [
        "org-omni",
      ]),
    ).toBe(2);
  });
});

describe("requireUserGraphLevel", () => {
  test("passes when one of the user's organizations meets the level", async () => {
    const { requireUserGraphLevel } = await importEntitlements();
    entitlementsByEntity = { "org-team": withTier("team") };
    await expect(
      requireUserGraphLevel("user-1", dbWithMemberships(["org-team"]), 1),
    ).resolves.toBeUndefined();
  });

  test("throws GRAPH_TIER_REQUIRED when no organization meets the level", async () => {
    const { requireUserGraphLevel } = await importEntitlements();
    entitlementsByEntity = { "org-free": null };
    try {
      await requireUserGraphLevel("user-1", dbWithMemberships(["org-free"]), 1);
      throw new Error("expected requireUserGraphLevel to throw");
    } catch (error: any) {
      expect(error.extensions?.code).toBe("GRAPH_TIER_REQUIRED");
      expect(error.extensions?.requiredLevel).toBe(1);
    }
  });

  test("throws the Team message for a user with no paid organization", async () => {
    const { requireUserGraphLevel } = await importEntitlements();
    await expect(
      requireUserGraphLevel("user-1", dbWithMemberships([]), 2),
    ).rejects.toThrow("This feature is available on the Team plan");
  });
});

/** Fake db whose user belongs to these organizations, flagged personal or not */
const dbWithWorkspaces = (
  workspaces: Array<{ organizationId: string; isPersonal: boolean }>,
) =>
  ({
    query: {
      organizationMemberTable: {
        findMany: async () =>
          workspaces.map(({ organizationId, isPersonal }) => ({
            organizationId,
            organization: { isPersonal },
          })),
      },
    },
  }) as never;

/**
 * A personal repository resolves its paid graph features against its owner's
 * PERSONAL workspace plan only. Regression: it took the max across every
 * membership, so one paid team workspace unlocked blast radius on all of its
 * members' personal repositories
 */
describe("getPersonalWorkspaceGraphLevel", () => {
  test("ignores a paid team membership", async () => {
    const { getPersonalWorkspaceGraphLevel } = await importEntitlements();
    entitlementsByEntity = {
      "org-personal": null, // free
      "org-team": withTier("team"), // level 2
    };
    expect(
      await getPersonalWorkspaceGraphLevel(
        "user-1",
        dbWithWorkspaces([
          { organizationId: "org-personal", isPersonal: true },
          { organizationId: "org-team", isPersonal: false },
        ]),
      ),
    ).toBe(0);
  });

  test("uses the personal workspace's own plan", async () => {
    const { getPersonalWorkspaceGraphLevel } = await importEntitlements();
    entitlementsByEntity = { "org-personal": withTier("team") };
    expect(
      await getPersonalWorkspaceGraphLevel(
        "user-1",
        dbWithWorkspaces([
          { organizationId: "org-personal", isPersonal: true },
        ]),
      ),
    ).toBe(2);
  });

  test("resolves to the free level when the personal workspace is unknown", async () => {
    const { getPersonalWorkspaceGraphLevel } = await importEntitlements();
    entitlementsByEntity = { "org-team": withTier("team") };
    expect(
      await getPersonalWorkspaceGraphLevel(
        "user-1",
        dbWithWorkspaces([{ organizationId: "org-team", isPersonal: false }]),
      ),
    ).toBe(0);
  });
});

describe("requirePersonalGraphLevel", () => {
  test("denies blast radius on a personal repo whose owner only pays for a team", async () => {
    const { requirePersonalGraphLevel } = await importEntitlements();
    entitlementsByEntity = { "org-team": withTier("team") };
    await expect(
      requirePersonalGraphLevel(
        "user-1",
        dbWithWorkspaces([
          { organizationId: "org-personal", isPersonal: true },
          { organizationId: "org-team", isPersonal: false },
        ]),
        2,
      ),
    ).rejects.toThrow("This feature is available on the Team plan");
  });

  test("passes when the personal workspace plan meets the level", async () => {
    const { requirePersonalGraphLevel } = await importEntitlements();
    entitlementsByEntity = { "org-personal": withTier("team") };
    await expect(
      requirePersonalGraphLevel(
        "user-1",
        dbWithWorkspaces([
          { organizationId: "org-personal", isPersonal: true },
        ]),
        2,
      ),
    ).resolves.toBeUndefined();
  });

  test("denies a missing owner", async () => {
    const { requirePersonalGraphLevel } = await importEntitlements();
    await expect(
      requirePersonalGraphLevel("", dbWithWorkspaces([]), 1),
    ).rejects.toThrow("This feature is available on the Pro plan");
  });
});

describe("max_collaborators", () => {
  test("is unlimited on every tier, with or without a billing account", async () => {
    const { isWithinLimit } = await importEntitlements();

    for (const tier of [null, "free", "pro", "team"]) {
      entitlementsResponse = tier === null ? null : withTier(tier);

      expect(
        await isWithinLimit(
          { organizationId: "org-1" },
          "max_collaborators",
          100_000,
        ),
      ).toBe(true);
    }
  });
});

describe("billing entity resolution", () => {
  beforeEach(() => {
    entitlementsResponse = null;
    entitlementsByEntity = {};
  });

  test("looks plans up by the identity provider id, not Arbor's row id", async () => {
    const { configureBillingEntityResolver, getOrganizationGraphLevel } =
      await importEntitlements();
    // Aether only knows the identity provider id
    entitlementsByEntity = { "idp-org-1": withGraphLevel(2) };
    configureBillingEntityResolver(async (id: string) =>
      id === "arbor-org-1" ? "idp-org-1" : null,
    );

    expect(await getOrganizationGraphLevel("arbor-org-1", [])).toBe(2);
  });

  test("a failed lookup reads as the free tier, never a paid one", async () => {
    const { configureBillingEntityResolver, getOrganizationGraphLevel } =
      await importEntitlements();
    entitlementsByEntity = { "idp-org-1": withGraphLevel(2) };
    configureBillingEntityResolver(async () => {
      throw new Error("db down");
    });

    expect(await getOrganizationGraphLevel("arbor-org-1", [])).toBe(0);
  });
});

describe("failed plan lookups", () => {
  /** Run `fn`, returning the lines it logged as errors */
  const loggedErrors = async (fn: () => Promise<unknown>) => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      await fn();
    } finally {
      console.error = original;
    }
    return lines;
  };

  test("enforce the free tier even for a paid organization", async () => {
    const { getOrganizationGraphLevel, isWithinLimit } =
      await importEntitlements();
    entitlementsResponse = withTier("team");
    lookupFailure = "status 401";

    expect(await getOrganizationGraphLevel("org-1")).toBe(0);
    // Past the 1 GB free storage cap, well inside the Team plan's
    expect(
      await isWithinLimit(
        { organizationId: "org-1" },
        "max_storage_bytes",
        2_000_000_000,
      ),
    ).toBe(false);
  });

  test("log the failure reason without the organization id", async () => {
    const { getOrganizationTier } = await importEntitlements();
    lookupFailure = "status 401";

    const lines = await loggedErrors(() => getOrganizationTier("org-secret"));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("plan lookup failed (status 401)");
    expect(lines[0]).toContain("free-tier limits");
    expect(lines[0]).not.toContain("org-secret");
  });

  test("treat a missing billing account as a free organization, not a failure", async () => {
    const { getOrganizationTier } = await importEntitlements();
    entitlementsResponse = null;

    const lines = await loggedErrors(async () => {
      expect(await getOrganizationTier("org-1")).toBe("free");
    });

    expect(lines).toHaveLength(0);
  });
});
