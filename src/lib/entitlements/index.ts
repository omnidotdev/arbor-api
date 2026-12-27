/**
 * Entitlements module for Arbor.
 *
 * Thin wrapper around @omnidotdev/providers BillingProvider.
 * When no billing account exists, or the plan lookup fails (Aether
 * unreachable, erroring, or refusing the service key), defaults to the
 * documented free-tier limits instead of failing: never a paid tier, and the
 * failure is logged so it cannot pass silently.
 */

import { isWithinLimit as checkLimit } from "@omnidotdev/providers/billing";
import { GraphQLError } from "graphql";

import { BILLING_BYPASS_ORG_IDS } from "lib/config/env.config";
import { logSafeError } from "lib/logging/logSafeError";
import { ENTITLEMENTS_CACHE_TTL_MS, billing } from "lib/providers";
import { graphLevelValue, tierValue } from "./values";

import type { EntitlementsResponse } from "@omnidotdev/providers/billing";
import type { Tier } from "./values";

/** Arbor app ID for entitlements */
export const APP_ID = "arbor";

/** An entity Aether bills and the billing provider caches entitlements by */
export interface BillingEntity {
  entityType: "organization" | "user";
  entityId: string;
}

/**
 * The billing provider cache target for a workspace, keyed on the identity
 * provider organization id Aether bills. The read path caches under it and an
 * entitlement event clears it, so both derive it here and cannot drift apart
 */
export const entitlementCacheTarget = (
  idpOrganizationId: string,
): BillingEntity => ({
  entityType: "organization",
  entityId: idpOrganizationId,
});

/**
 * Billing entities seen per Aether billing account. An entitlement event names
 * only the billing account, while the billing provider caches by entity, so
 * this maps the event back to the workspace keys it must drop. Bounded, least
 * recently read account evicted first: an evicted account only waits out the
 * provider's cache TTL for its next plan change
 */
const entitiesByBillingAccount = new Map<string, Map<string, BillingEntity>>();

/** Most billing accounts remembered at once */
const MAX_BILLING_ACCOUNTS = 10_000;

const entityKey = (entity: BillingEntity) =>
  `${entity.entityType}:${entity.entityId}`;

/**
 * Entitlement answers the billing provider currently caches, mirrored per cache
 * key (`<entityType>:<entityId>:<productId>`), so a clear can count the live
 * entries it removed when the installed provider returns no count. A fresh
 * fetch returns a new object while a cache hit returns the cached one, so a
 * new object marks a new cache entry
 */
const cachedAnswers = new Map<
  string,
  { answer: EntitlementsResponse; expiresAt: number }
>();

/**
 * Remember which billing account an entity's entitlements came from, so an
 * entitlement event naming that account can drop the entity's cache, and
 * mirror the provider's cache entry for the answer
 */
function recordBillingAccount(
  entity: BillingEntity,
  entitlements: EntitlementsResponse | null,
): void {
  // A missing account or an outage is never cached
  if (!entitlements) return;

  const answerKey = `${entityKey(entity)}:${APP_ID}`;

  if (cachedAnswers.get(answerKey)?.answer !== entitlements) {
    cachedAnswers.delete(answerKey);
    cachedAnswers.set(answerKey, {
      answer: entitlements,
      expiresAt: Date.now() + ENTITLEMENTS_CACHE_TTL_MS,
    });

    if (cachedAnswers.size > MAX_BILLING_ACCOUNTS) {
      const oldest = cachedAnswers.keys().next().value;
      if (oldest !== undefined) cachedAnswers.delete(oldest);
    }
  }

  const billingAccountId = entitlements.billingAccountId;
  if (!billingAccountId) return;

  const entities = entitiesByBillingAccount.get(billingAccountId) ?? new Map();

  entities.set(entityKey(entity), entity);

  // Reinsert so map order tracks recency, then evict the stalest account
  entitiesByBillingAccount.delete(billingAccountId);
  entitiesByBillingAccount.set(billingAccountId, entities);

  if (entitiesByBillingAccount.size > MAX_BILLING_ACCOUNTS) {
    const stalest = entitiesByBillingAccount.keys().next().value;
    if (stalest !== undefined) entitiesByBillingAccount.delete(stalest);
  }
}

/**
 * Organization IDs exempt from billing/tier limits (Omni internal orgs),
 * derived once from the comma-separated BILLING_BYPASS_ORG_IDS env var. Used as
 * the default bypass for graph-capability checks so callers don't have to thread
 * it through.
 */
const DEFAULT_BYPASS_ORG_IDS: string[] =
  BILLING_BYPASS_ORG_IDS?.split(",")
    .map((id) => id.trim())
    .filter(Boolean) ?? [];

/**
 * Graph capability levels, mirroring the SSOT graph_level operationalLimits.
 * Level 1 unlocks the org-wide polyrepo graph (cross-repo dependency edges);
 * level 2 unlocks dependency blast-radius analysis and Weaver orchestration.
 */
export const GRAPH_LEVEL = {
  /** Per-repository dependency graph (free tier) */
  BASIC: 0,
  /** Org-wide polyrepo graph with cross-repo edges (pro tier) */
  ORG: 1,
  /** Dependency blast-radius + Weaver orchestration (team tier) */
  BLAST_RADIUS: 2,
} as const;

/**
 * Thrown when an organization's plan does not include a graph capability.
 *
 * NOTE: graph plugins must throw the GraphQLError raised by requireGraphLevel,
 * not this plain Error subclass. graphql-yoga masks any thrown plain Error to
 * "Unexpected error" in production, so a GraphTierError would never reach the
 * client. Kept for callers outside the GraphQL boundary (e.g. REST/git paths)
 * that want a typed graph-tier failure.
 * @knipignore Retained typed error for non-GraphQL callers
 */
export class GraphTierError extends Error {
  readonly requiredLevel: number;
  constructor(requiredLevel: number) {
    super(
      requiredLevel >= GRAPH_LEVEL.BLAST_RADIUS
        ? "This feature is available on the Team plan"
        : "This feature is available on the Pro plan",
    );
    this.name = "GraphTierError";
    this.requiredLevel = requiredLevel;
  }
}

/**
 * Default free-tier limits applied when no billing account exists.
 * Prevents hard failures for orgs that haven't been provisioned in Aether.
 */
// catalog-snapshot: arbor max_collaborators max_private_repos max_storage_bytes graph_level (omni-api planConfigs.ts)
const DEFAULT_LIMITS: Record<string, Record<string, number>> = {
  // -1 = unlimited: every tier includes unlimited collaborators
  max_collaborators: { free: -1, pro: -1, team: -1 },
  max_private_repos: { free: -1, pro: -1, team: -1 },
  max_storage_bytes: {
    // Mirrors the omni-api catalog SSOT (planConfigs.ts): 1 GB / 25 GB / 100 GB
    free: 1_073_741_824,
    pro: 26_843_545_600,
    team: 107_374_182_400,
  },
  // Graph capability tier: 0 basic (per-repo), 1 org-wide polyrepo graph,
  // 2 dependency blast-radius + Weaver orchestration. Enforced by requiring
  // the org's graph_level to meet a minimum via requireGraphLevel below
  graph_level: { free: 0, pro: 1, team: 2 },
};

/**
 * Error thrown when entitlements service is unavailable.
 * Callers should catch this and return appropriate error to user.
 * @knipignore Used by plugins
 */
export class EntitlementsUnavailableError extends Error {
  constructor(message: string) {
    super(`Entitlements service unavailable: ${message}`);
    this.name = "EntitlementsUnavailableError";
  }
}

/**
 * Maps an Arbor organization row id to the identity provider's organization id
 * (the id Aether keys billing accounts on), or null when it is not an Arbor
 * organization row
 */
type BillingEntityResolver = (organizationId: string) => Promise<string | null>;

let resolveBillingEntity: BillingEntityResolver = async () => null;

/** Arbor organization id -> identity provider organization id (never changes) */
const billingEntityCache = new Map<string, string>();

/**
 * Install the lookup from an Arbor organization row id to its identity
 * provider id. Aether keys billing on the identity provider id, while every
 * caller holds Arbor's own row id, so without this no plan would ever resolve
 * and every workspace would read as the free tier. Called once at boot
 */
export const configureBillingEntityResolver = (
  resolver: BillingEntityResolver,
): void => {
  resolveBillingEntity = resolver;
  billingEntityCache.clear();
};

/**
 * The id to look an organization up by in billing: its identity provider id
 * when the given id is an Arbor organization row, else the id as given
 */
async function billingEntityId(organizationId: string): Promise<string> {
  const cached = billingEntityCache.get(organizationId);
  if (cached) return cached;

  let resolved: string | null;
  try {
    resolved = await resolveBillingEntity(organizationId);
  } catch (error) {
    // Unresolvable now: the lookup by the raw id finds no plan, so the
    // organization reads as the free tier (never a paid one) until it resolves
    console.error(
      "[entitlements] billing entity lookup failed:",
      logSafeError(error),
    );
    return organizationId;
  }
  if (!resolved) return organizationId;

  billingEntityCache.set(organizationId, resolved);
  return resolved;
}

/**
 * Fetch entitlements for an organization from the billing provider, keyed on
 * the identity provider id Aether bills.
 *
 * Fails closed to the free tier: a missing billing account is a legitimate
 * free organization, while a failed lookup (Aether unreachable, erroring, or
 * refusing this service's key) also resolves to the free-tier limits, never a
 * paid tier, and is logged so a misconfigured key cannot hide behind defaults
 */
async function getOrganizationEntitlements(
  organizationId: string,
): Promise<EntitlementsResponse | null> {
  const entity = entitlementCacheTarget(await billingEntityId(organizationId));

  const result = await billing.getEntitlementsResult(
    entity.entityType,
    entity.entityId,
    APP_ID,
  );

  if (result.status === "unavailable") {
    // Ids stay out of the log line: the reason is what an operator acts on
    console.error(
      `[entitlements] plan lookup failed (${result.error}), enforcing free-tier limits`,
    );
    return null;
  }

  const entitlements = result.status === "success" ? result.data : null;

  recordBillingAccount(entity, entitlements);

  return entitlements;
}

/**
 * Check if an organization is within its limit for a resource.
 * This is the primary function for authorization plugins.
 *
 * @param entity - Object with organizationId
 * @param limitKey - The limit key to check (e.g., "max_private_repos")
 * @param currentCount - Current count of resources
 * @param billingBypassOrgIds - Organization IDs exempt from billing limits
 */
export async function isWithinLimit(
  entity: { organizationId: string },
  limitKey: string,
  currentCount: number,
  billingBypassOrgIds: string[] = [],
): Promise<boolean> {
  // Bypass check for exempt organizations (e.g., Omni internal orgs)
  if (billingBypassOrgIds.includes(entity.organizationId)) {
    return true;
  }

  const entitlements = await getOrganizationEntitlements(entity.organizationId);

  return checkLimit(entitlements, limitKey, currentCount, DEFAULT_LIMITS);
}

/**
 * Check whether an organization's graph capability tier meets a minimum level.
 * Level 1 unlocks the org-wide polyrepo graph (cross-repo dependency edges);
 * level 2 unlocks dependency blast-radius analysis and Weaver orchestration.
 *
 * Reuses the numeric limit check: the org passes when its graph_level
 * entitlement is at least requiredLevel. Falls back to free-tier (level 0)
 * when Aether is unavailable, so self-hosted deployments without billing get
 * the per-repository graph and paid graph tiers stay a hosted-plan capability.
 * @knipignore Used by graph plugins
 */
export async function getOrganizationGraphLevel(
  organizationId: string,
  billingBypassOrgIds: string[] = DEFAULT_BYPASS_ORG_IDS,
): Promise<number> {
  // Exempt orgs (e.g. Omni internal) get the highest capability tier
  if (billingBypassOrgIds.includes(organizationId)) {
    return DEFAULT_LIMITS.graph_level?.team ?? 2;
  }

  const entitlements = await getOrganizationEntitlements(organizationId);

  // Prefer an explicit graph_level entitlement when Aether provides one
  const explicit = entitlements?.entitlements.find(
    (e) =>
      e.featureKey === `${APP_ID}:graph_level` ||
      e.featureKey === "graph_level",
  );
  const level = graphLevelValue(explicit?.value);
  if (level !== null) return level;

  // Fall back to the tier -> level map (mirrors the SSOT operationalLimits),
  // so self-hosted deployments without Aether resolve to the free-tier graph
  const tier = tierFromEntitlements(entitlements);
  return DEFAULT_LIMITS.graph_level?.[tier] ?? 0;
}

/**
 * Boolean form of the graph-capability check, for callers that branch on the
 * tier rather than gating a GraphQL field (which should use requireGraphLevel).
 * @knipignore Used by graph plugins
 */
export async function hasGraphLevel(
  entity: { organizationId: string },
  requiredLevel: number,
  billingBypassOrgIds: string[] = [],
): Promise<boolean> {
  const level = await getOrganizationGraphLevel(
    entity.organizationId,
    billingBypassOrgIds,
  );
  return level >= requiredLevel;
}

/**
 * Enforce that an organization's graph capability tier meets a minimum level,
 * throwing a client-visible GraphQLError when it does not.
 *
 * This MUST throw a GraphQLError, not a plain Error: graphql-yoga masks any
 * thrown plain Error to "Unexpected error" in production, so an upgrade prompt
 * would never reach the client. The stable `extensions.code` of
 * GRAPH_TIER_REQUIRED plus `requiredLevel` survive masking, letting the UI show
 * the correct upgrade path.
 *
 * graph_level is an ORGANIZATION entitlement because billing is per-organization,
 * so this gates ORGANIZATION-owned surfaces. A null organizationId resolves to
 * the free tier (level 0). A personal repository gates on its owner's personal
 * workspace plan via requirePersonalGraphLevel, and the user-scoped org-wide
 * graph on the viewer's capability via requireUserGraphLevel.
 *
 * Falls back to the free tier when Aether is unavailable (see
 * getOrganizationGraphLevel), so self-hosted deployments without billing keep
 * the free per-repository graph and paid tiers stay a hosted-plan capability.
 */
export async function requireGraphLevel(
  organizationId: string | null | undefined,
  requiredLevel: number,
  billingBypassOrgIds: string[] = DEFAULT_BYPASS_ORG_IDS,
): Promise<void> {
  const level =
    organizationId != null
      ? await getOrganizationGraphLevel(organizationId, billingBypassOrgIds)
      : GRAPH_LEVEL.BASIC;

  if (level < requiredLevel) throw graphTierRequiredError(requiredLevel);
}

/**
 * Client-visible error for a graph capability the caller's plan does not cover.
 *
 * MUST be a GraphQLError, not a plain Error: graphql-yoga masks any thrown plain
 * Error to "Unexpected error" in production, so the upgrade prompt would never
 * reach the client. The stable `extensions.code` of GRAPH_TIER_REQUIRED plus
 * `requiredLevel` survive masking, letting the UI show the right upgrade path.
 */
function graphTierRequiredError(requiredLevel: number): GraphQLError {
  return new GraphQLError(
    requiredLevel >= GRAPH_LEVEL.BLAST_RADIUS
      ? "This feature is available on the Team plan"
      : "This feature is available on the Pro plan",
    { extensions: { code: "GRAPH_TIER_REQUIRED", requiredLevel } },
  );
}

/**
 * The subset of the db a user's graph-level resolution needs: the mirrored
 * organization memberships. Structurally typed so the resolution can be unit
 * tested with a fake db and so entitlements does not depend on the db module.
 */
interface GraphMembershipDb {
  query: {
    organizationMemberTable: {
      findMany: (args: {
        columns: { organizationId: true };
        where: (table: any, ops: { eq: (a: any, b: any) => any }) => any;
      }) => Promise<Array<{ organizationId: string }>>;
    };
  };
}

/**
 * The graph capability a USER carries: the highest graph_level across every
 * organization they belong to.
 *
 * graph_level is an organization entitlement because billing is per-organization,
 * which leaves the user-scoped org-wide polyrepo graph (which spans a user's
 * repos across many orgs) with no single organization to gate on. It resolves
 * its tier from the viewer's paid memberships instead, so a viewer paying for
 * any workspace gets the aggregated view. A PERSONAL repository does not use
 * this: it resolves against its owner's personal workspace plan (see
 * getPersonalWorkspaceGraphLevel), so a team membership never unlocks paid
 * features on personal repositories.
 *
 * Falls back to the free level (0) for a user in no organizations.
 * @knipignore Exported for unit tests; wrapped by requireUserGraphLevel
 */
export async function getUserMaxGraphLevel(
  userId: string,
  db: GraphMembershipDb,
  billingBypassOrgIds: string[] = DEFAULT_BYPASS_ORG_IDS,
): Promise<number> {
  const memberships = await db.query.organizationMemberTable.findMany({
    columns: { organizationId: true },
    where: (table, { eq }) => eq(table.userId, userId),
  });

  if (memberships.length === 0) return GRAPH_LEVEL.BASIC;

  const levels = await Promise.all(
    memberships.map((membership) =>
      getOrganizationGraphLevel(membership.organizationId, billingBypassOrgIds),
    ),
  );

  return Math.max(GRAPH_LEVEL.BASIC, ...levels);
}

/**
 * Enforce that a USER's graph capability (max across their organizations) meets
 * a minimum level, throwing a client-visible GRAPH_TIER_REQUIRED GraphQLError
 * when it does not. The user-scoped counterpart to requireGraphLevel, for the
 * org-wide polyrepo graph, which has no single organization to bill.
 */
export async function requireUserGraphLevel(
  userId: string,
  db: GraphMembershipDb,
  requiredLevel: number,
  billingBypassOrgIds: string[] = DEFAULT_BYPASS_ORG_IDS,
): Promise<void> {
  const level = await getUserMaxGraphLevel(userId, db, billingBypassOrgIds);
  if (level < requiredLevel) throw graphTierRequiredError(requiredLevel);
}

/**
 * The subset of the db resolving a personal workspace needs: the user's
 * mirrored memberships with each organization's personal flag. Structurally
 * typed so the resolution can be unit tested with a fake db.
 */
interface PersonalWorkspaceDb {
  query: {
    organizationMemberTable: {
      findMany: (args: {
        columns: { organizationId: true };
        where: (table: any, ops: { eq: (a: any, b: any) => any }) => any;
        with: { organization: { columns: { isPersonal: true } } };
      }) => Promise<
        Array<{
          organizationId: string;
          organization: { isPersonal: boolean } | null;
        }>
      >;
    };
  };
}

/**
 * The graph capability of a user's PERSONAL workspace: the plan a personal
 * repository (one with no owning organization) is billed under.
 *
 * Resolved against the personal workspace's own plan only, never the user's
 * other memberships, so paying for a team workspace does not also unlock paid
 * graph features on the member's personal repositories. Falls back to the free
 * level (0) when the personal workspace is unknown to Arbor.
 * @knipignore Exported for unit tests; wrapped by requirePersonalGraphLevel
 */
export async function getPersonalWorkspaceGraphLevel(
  userId: string,
  db: PersonalWorkspaceDb,
  billingBypassOrgIds: string[] = DEFAULT_BYPASS_ORG_IDS,
): Promise<number> {
  const memberships = await db.query.organizationMemberTable.findMany({
    columns: { organizationId: true },
    where: (table, { eq }) => eq(table.userId, userId),
    with: { organization: { columns: { isPersonal: true } } },
  });

  const personal = memberships.find(
    (membership) => membership.organization?.isPersonal,
  );
  if (!personal) return GRAPH_LEVEL.BASIC;

  return getOrganizationGraphLevel(
    personal.organizationId,
    billingBypassOrgIds,
  );
}

/**
 * Enforce that a user's personal workspace plan meets a graph capability
 * level, throwing a client-visible GRAPH_TIER_REQUIRED GraphQLError when it
 * does not. The gate for paid graph features on a personal repository.
 */
export async function requirePersonalGraphLevel(
  userId: string,
  db: PersonalWorkspaceDb,
  requiredLevel: number,
  billingBypassOrgIds: string[] = DEFAULT_BYPASS_ORG_IDS,
): Promise<void> {
  const level = userId
    ? await getPersonalWorkspaceGraphLevel(userId, db, billingBypassOrgIds)
    : GRAPH_LEVEL.BASIC;
  if (level < requiredLevel) throw graphTierRequiredError(requiredLevel);
}

/**
 * Check if an organization is within its limit.
 * Lower-level function without bypass logic.
 * @knipignore Used by scripts
 */
export async function checkOrganizationLimit(
  organizationId: string,
  limitKey: string,
  currentCount: number,
): Promise<boolean> {
  const entitlements = await getOrganizationEntitlements(organizationId);

  return checkLimit(entitlements, limitKey, currentCount, DEFAULT_LIMITS);
}

/**
 * Resolve the tier from an entitlements response, defaulting to "free" when
 * absent (no billing account yet, or Aether unavailable).
 */
function tierFromEntitlements(entitlements: EntitlementsResponse | null): Tier {
  const tierEntitlement = entitlements?.entitlements.find(
    (e) => e.featureKey === `${APP_ID}:tier` || e.featureKey === "tier",
  );

  return tierValue(tierEntitlement?.value);
}

/**
 * Get the tier for an organization.
 * Returns "free" if org not found (no billing account yet).
 * @knipignore Used by scripts
 */
export async function getOrganizationTier(
  organizationId: string,
): Promise<Tier> {
  const entitlements = await getOrganizationEntitlements(organizationId);

  return tierFromEntitlements(entitlements);
}

/**
 * Drop an entity's cached entitlements.
 * @returns How many live cached entries were removed.
 */
function clearCachedEntitlements(entity: BillingEntity): number {
  const prefix = `${entityKey(entity)}:`;
  const now = Date.now();
  let mirrored = 0;

  for (const [key, { expiresAt }] of cachedAnswers) {
    if (!key.startsWith(prefix)) continue;
    if (now <= expiresAt) mirrored++;
    cachedAnswers.delete(key);
  }

  const removed: unknown = billing.invalidateCache?.(
    entity.entityType,
    entity.entityId,
  );

  // A provider that predates the count returns nothing, so the mirror stands in
  return typeof removed === "number" ? removed : mirrored;
}

/**
 * Drop the cached entitlements of the workspaces an entitlement change names:
 * the entity itself, and every entity read under its billing account, so the
 * next limit check refetches them from Aether. An account never read here has
 * nothing cached to drop.
 * @returns The entities dropped, and how many live cached entries that removed.
 */
export function invalidateEntitlements({
  entity,
  billingAccountId,
}: {
  entity?: BillingEntity;
  billingAccountId?: string;
}): { entities: BillingEntity[]; cleared: number } {
  const dropped = new Map<string, BillingEntity>();

  if (entity) dropped.set(entityKey(entity), entity);

  if (billingAccountId)
    for (const [key, billed] of entitiesByBillingAccount.get(
      billingAccountId,
    ) ?? [])
      dropped.set(key, billed);

  let cleared = 0;
  for (const billed of dropped.values())
    cleared += clearCachedEntitlements(billed);

  return { entities: [...dropped.values()], cleared };
}
