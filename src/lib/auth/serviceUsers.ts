/**
 * Declarative definition of a first-party SERVICE USER.
 *
 * A service user is a non-interactive Omni principal (a bot account) that an
 * Omni product authenticates AS when it acts against Arbor on behalf of its own
 * users. Arbor is user-centric (repositories have `ownerId -> user`, and callers
 * authenticate AS a user), so a product that owns repos on its users' behalf
 * needs a real `user` row, not an M2M client-credentials token (which carries no
 * user and is rejected by `resolveUserFromToken`).
 *
 * The user's identity originates in Gatekeeper: `identityProviderId` is the
 * Gatekeeper `sub` (pinned to a checked-in literal, mirroring the Gatekeeper
 * service-user seed), so the same principal is recognised across both services.
 * The LOCAL `user.id` is still DB-generated (random) and is NOT this value: it
 * is what the beta gate, RLS, and PAT ownership key on, so it must be read back
 * after the seed runs (the seed logs it).
 */
export interface ServiceUserDef {
  /**
   * The Gatekeeper `sub` for this principal, stored as `user.identity_provider_id`
   * (unique). Pinned to a literal so the row is reproducible across a rebuilt
   * database and matches the Gatekeeper seed. This is NOT the local `user.id`.
   */
  identityProviderId: string;
  /** Unique Arbor handle (the `user.username` column). */
  username: string;
  /** Display name (the `user.name` column). */
  name: string;
  /** Unique email (the `user.email` column). */
  email: string;
  /**
   * Label for the long-lived write PAT this principal uses. Used by the one-shot
   * mint script (`scripts/mintServiceUserPat.ts`) as the idempotency key: a PAT
   * with this name is minted at most once per user.
   */
  patName: string;
  /**
   * What that PAT may do: `write` for a product that pushes, `read` for a
   * principal that only clones (the mint script honors it)
   */
  patPermission: "read" | "write";
  /**
   * Whether this product may create workspace repositories on a member's
   * behalf (`createWorkspaceRepository`), receiving write on each one it
   * creates. Off for read-only principals
   */
  actsForMembers: boolean;
  /**
   * Whether this principal may mint short-lived read tokens for one workspace
   * repository at a time (`POST /internal/repositories/:owner/:repo/read-tokens`).
   * A build platform uses these instead of a long-lived credential that reads
   * every repository it can see.
   *
   * Only for a principal whose token never leaves the platform's own control
   * plane. A token copied into tenant namespaces (as `fractal-builds`' is)
   * must never mint: any tenant holding it could mint for every workspace
   */
  mintsRepositoryReadTokens: boolean;
}

/**
 * Every first-party Arbor service user. The boot seed
 * (`scripts/db/seedServiceUsers.ts`) upserts these rows on a fresh or rebuilt
 * database; the PAT each one uses is minted out-of-band (see
 * `scripts/mintServiceUserPat.ts`). Add new service users here.
 */
export const FIRST_PARTY_SERVICE_USERS: ServiceUserDef[] = [
  {
    // Keystone's publishing principal. Keystone creates each published site's
    // repository in the WORKSPACE that owns the site, on a member's behalf
    // (createWorkspaceRepository), and pushes to it as a write collaborator on
    // that repository only. The identityProviderId is the Gatekeeper sub the
    // gatekeeper-app service-user seed pins for keystone-publisher@omni.dev
    identityProviderId: "17362f35-7ff9-44e3-9fd3-99ed4adf36d9",
    username: "keystone",
    name: "Keystone Publisher",
    email: "keystone-publisher@omni.dev",
    patName: "keystone-publisher",
    patPermission: "write",
    actsForMembers: true,
    mintsRepositoryReadTokens: false,
  },
  {
    // Fractal's shared build reader. Its READ-only PAT is the per-host clone
    // credential the platform copies into EVERY project namespace, so any
    // tenant can read it; it therefore reaches only public repositories and
    // never mints read tokens. It never writes and never acts for members. The
    // identityProviderId is the Gatekeeper sub the gatekeeper-app seed pins for
    // fractal-builds@omni.dev
    identityProviderId: "a62c31cb-2e76-4c3e-b1de-3766669398fd",
    username: "fractal-builds",
    name: "Fractal Builds",
    email: "fractal-builds@omni.dev",
    patName: "fractal-builds-read",
    patPermission: "read",
    actsForMembers: false,
    mintsRepositoryReadTokens: false,
  },
  {
    // Fractal's read-token minter. The platform's control plane alone holds
    // its PAT (never distributed to a project namespace) and uses it to mint a
    // short-lived read token for one workspace repository at a time, bound to
    // the workspace whose project builds from it (see mintRepositoryReadToken),
    // so a project namespace receives a credential for its own source only.
    // Its PAT reads nothing private by itself (it owns no repository and
    // belongs to no workspace), never writes, and never acts for members.
    // There is deliberately no Gatekeeper account behind this identityProviderId
    // (a fixed random id, not a Gatekeeper sub): nobody can sign in as it, so
    // its PAT is the only way to act as it
    identityProviderId: "5284986e-0655-4897-b2a3-20795589ed93",
    username: "fractal-token-minter",
    name: "Fractal Token Minter",
    email: "fractal-token-minter@omni.dev",
    patName: "fractal-token-minter",
    patPermission: "read",
    actsForMembers: false,
    mintsRepositoryReadTokens: true,
  },
];

/**
 * Whether a user is the service principal of a first-party product whose
 * definition sets `flag`, matched on the pinned identity-provider id (the
 * Gatekeeper sub).
 */
export const isServiceUserWith = (
  user: { identityProviderId: string } | null,
  flag: "actsForMembers" | "mintsRepositoryReadTokens",
): boolean =>
  !!user &&
  FIRST_PARTY_SERVICE_USERS.some(
    (def) => def[flag] && def.identityProviderId === user.identityProviderId,
  );

/**
 * Whether a user is any first-party service principal, matched on the pinned
 * identity-provider id
 */
export const isServiceUser = (user: { identityProviderId: string }): boolean =>
  FIRST_PARTY_SERVICE_USERS.some(
    (def) => def.identityProviderId === user.identityProviderId,
  );
