/**
 * Environment variables.
 */
export const {
  NODE_ENV,
  PORT = 4000,
  // Port of the service-to-service listener (`/internal/*`, build read-token
  // minting). Never exposed publicly: only a cluster-internal Service routes
  // to it, and the public listener on PORT refuses every `/internal` path.
  // 4091 is clear of every other fleet service's local port
  INTERNAL_PORT = 4091,
  HOST = "0.0.0.0",
  DATABASE_URL,
  // Optional. Connection used only for GraphQL query execution, so it can be
  // pointed at a constrained role while internal callers (authentication, git
  // access, the merge queue, webhooks) keep DATABASE_URL. Defaults to
  // DATABASE_URL, which is the current single-role behaviour
  GRAPHQL_DATABASE_URL,
  AUTH_BASE_URL,
  // Comma-separated audiences a JWT access token must carry (defaults to
  // https://api.arbor.omni.dev). Opaque tokens carry none and are checked by
  // userinfo
  AUTH_AUDIENCE,
  // Comma-separated OAuth client ids of Arbor's own sign-in clients. An opaque
  // token from any other client is logged or refused (see AUTH_AUDIENCE_MODE).
  // Unset accepts opaque tokens from any client
  AUTH_CLIENT_IDS,
  // `log` (default) accepts a token issued for another API or client and logs
  // it; `enforce` refuses it
  AUTH_AUDIENCE_MODE,
  // Bearer key presented to Gatekeeper's /api/stats for the public Omni
  // userbase count shown on /apply (unset = falls back to the local applicant
  // count)
  STATS_SERVICE_KEY,
  GRAPHQL_MAX_COMPLEXITY_COST,
  CORS_ALLOWED_ORIGINS,
  PROTECT_ROUTES,
  AUTH_DEBUG,
  // Billing entitlements
  BILLING_BASE_URL,
  BILLING_WEBHOOK_SECRET,
  BILLING_SERVICE_API_KEY,
  // PDP authorization

  AUTHZ_API_URL,
  // Warden service key, sent with Omni staff list checks (required with
  // AUTHZ_API_URL: the staff gate refuses to boot without both)
  AUTHZ_SERVICE_KEY,
  // IDP webhooks
  IDP_WEBHOOK_SECRET,
  // Vortex event emission
  VORTEX_API_URL,
  VORTEX_API_KEY,
  // HMAC secret Vortex signs webhook deliveries with (the hmacSecret returned
  // when the decision subscription is created). Verifies POST /webhooks/vortex
  VORTEX_WEBHOOK_SECRET,
  // Public URL Vortex delivers webhooks to (this service's /webhooks/vortex)
  WEBHOOK_TARGET_URL,
  // Herald transactional email (closed-beta lifecycle mail). Unset = noop
  // provider (no email sent), so the beta flow degrades gracefully
  HERALD_API_URL,
  HERALD_API_KEY,
  // Sender for beta emails (RFC 5322, may include a display name). Defaults to
  // "Arbor <arbor@send.omni.dev>" when unset
  NOTIFICATION_FROM_EMAIL,
  // Public base URL of the arbor web app, linked as the CTA in beta emails.
  // Defaults to https://arbor.omni.dev
  APP_BASE_URL,
  // Billing bypass (org IDs that skip billing checks)
  BILLING_BYPASS_ORG_IDS,
  // Closed-beta gate: default-denied whitelist enforced across the app. Off by
  // default (unset) so the gate is inert until explicitly enabled at rollout
  ARBOR_BETA_GATE_ENABLED,
  // Comma-separated user IDs allowed through the closed-beta gate without an
  // approved application (env bypass alongside the billing-bypass admins)
  ARBOR_BETA_WHITELIST_USER_IDS,
  // Pre-launch "coming soon" switch. When "false", arbor is not open yet: only
  // the founder whitelist (ARBOR_BETA_WHITELIST_USER_IDS) may reach the app or
  // git; approved testers and Omni staff wait. Any other value (or unset) means
  // launched, and the normal closed-beta gate applies
  ARBOR_LAUNCHED,
  // Meilisearch (unified search)
  MEILISEARCH_URL,
  MEILISEARCH_MASTER_KEY,
  // Escape hatch for the boot-time row-level security check. Set to "true" only
  // to roll GRAPHQL_DATABASE_URL back to the privileged role, which the check
  // would otherwise refuse to start under
  ALLOW_RLS_BYPASS,
  // arbor-git backend (Rust/gitoxide gRPC daemon). Off by default: when
  // USE_ARBOR_GIT is "true" and GIT_SERVICE_URL is set, git operations are
  // delegated to arbor-git; otherwise the in-process path is used
  USE_ARBOR_GIT,
  GIT_SERVICE_URL,
  // Public base URL repositories are cloned from, as `{GIT_BASE_URL}/{owner}/
  // {slug}.git`. Listed in "Download your data" archives. Defaults to
  // https://git.arbor.omni.dev
  GIT_BASE_URL,
} = process.env;

export const isDevEnv = NODE_ENV === "development",
  isProdEnv = NODE_ENV === "production",
  protectRoutes = isProdEnv || PROTECT_ROUTES === "true",
  isAuthzEnabled = !!AUTHZ_API_URL,
  /** Whether the closed-beta whitelist gate is active */
  betaGateEnabled = ARBOR_BETA_GATE_ENABLED === "true",
  /** Whether arbor is launched. When false, only founders reach the app */
  arborLaunched = ARBOR_LAUNCHED !== "false";

// Both listeners bind on boot, so one port for both cannot work. Fail loudly
// rather than let the second bind error obscure the cause
if (Number(INTERNAL_PORT) === Number(PORT)) {
  throw new Error(
    `INTERNAL_PORT (${INTERNAL_PORT}) must differ from PORT (${PORT}): the internal listener is never public`,
  );
}

/**
 * User IDs allowed through the closed-beta gate without an approved application,
 * derived once from the comma-separated ARBOR_BETA_WHITELIST_USER_IDS env var
 */
export const betaWhitelistUserIds: string[] =
  ARBOR_BETA_WHITELIST_USER_IDS?.split(",")
    .map((id) => id.trim())
    .filter(Boolean) ?? [];

/** Whether search indexing is enabled */
export const isSearchEnabled = !!MEILISEARCH_URL && !!MEILISEARCH_MASTER_KEY;

/**
 * Whether git is delegated to the arbor-git backend. Requires both the flag on
 * and a service URL. Once on, arbor-git is the repository of record: an
 * unreachable backend fails git requests rather than falling back to the
 * in-process path, whose local copies are not kept in sync.
 */
export const useArborGit = USE_ARBOR_GIT === "true" && !!GIT_SERVICE_URL;

/**
 * Connection string for GraphQL query execution.
 *
 * Falls back to `DATABASE_URL`, so an unset `GRAPHQL_DATABASE_URL` keeps the
 * single-role behaviour exactly. Setting it is what lets row-level security
 * constrain GraphQL without also constraining the authentication path that has
 * to read a user row to discover who the caller is.
 */
export const graphqlDatabaseUrl = GRAPHQL_DATABASE_URL || DATABASE_URL;

/**
 * Public base URL of the arbor web app, linked as the call to action in
 * closed-beta emails. Defaults to production when unset.
 */
export const appBaseUrl = APP_BASE_URL || "https://arbor.omni.dev";

/**
 * Public base URL repositories are cloned from. Defaults to the production
 * clone host when unset.
 */
export const gitBaseUrl = (
  GIT_BASE_URL || "https://git.arbor.omni.dev"
).replace(/\/+$/, "");

/**
 * Bearer key Gatekeeper presents to `GET /account-export/:userId` when it
 * builds a person's "Download your data" archive. Read at request time, so a
 * rotation needs no code path to re-read it; unset refuses every export.
 */
export const accountExportServiceKey = (): string | undefined =>
  process.env.ACCOUNT_EXPORT_SERVICE_KEY;

// Startup warnings for optional integrations
if (!BILLING_BASE_URL)
  console.warn("BILLING_BASE_URL not set, billing disabled");
// Aether refuses every entitlement read without the service key, so each
// organization, paid or comped, would silently run on free-tier limits
else if (!BILLING_SERVICE_API_KEY)
  console.warn(
    "BILLING_SERVICE_API_KEY not set, plan lookups disabled and every organization gets free-tier limits",
  );
if (!AUTHZ_API_URL)
  console.warn(
    "AUTHZ_API_URL not set, authorization and the staff list disabled",
  );
if (!VORTEX_API_URL)
  console.warn("VORTEX_API_URL not set, event streaming disabled");
if (!process.env.ACCOUNT_EXPORT_SERVICE_KEY?.trim())
  console.warn(
    "ACCOUNT_EXPORT_SERVICE_KEY not set, account data exports disabled",
  );
if (!MEILISEARCH_URL) console.warn("MEILISEARCH_URL not set, search disabled");
if (!(HERALD_API_URL && HERALD_API_KEY))
  console.warn("HERALD_API_URL/HERALD_API_KEY not set, beta emails disabled");
