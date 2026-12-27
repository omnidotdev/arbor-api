import { createHash, randomBytes } from "node:crypto";

import { eq } from "drizzle-orm";

import { authUnavailable } from "lib/auth/authUnavailable";
import {
  readOrganizationClaims,
  refreshTokenUserMemberships,
} from "lib/auth/organizationMembership";
import { dbPool } from "lib/db/db";
import {
  personalAccessTokenRepositoryTable,
  personalAccessTokenTable,
} from "lib/db/schema";
import { isDeletedAccount } from "lib/idp/deletedAccount";
import describeError from "lib/logging/describeError";

import type { ResolvedUser } from "lib/auth/resolveUserFromToken";
import type { RepositoryScope, TokenScope } from "lib/auth/tokenScope";

/**
 * Prefix that marks a credential as an Arbor personal access token (PAT).
 * Git sends the token as the HTTP Basic-auth password; this prefix lets the
 * auth layer distinguish a PAT from an IDP session JWT without a lookup.
 */
export const PAT_PREFIX = "arbor_pat_";

/** Number of leading characters kept as the non-secret display prefix */
const PREFIX_DISPLAY_LENGTH = 14;

/** Milliseconds in a day, for translating an expiresInDays lifetime */
const MS_PER_DAY = 86_400_000;

/** Database surface required to resolve a PAT to a user */
type PatResolveDb = Pick<typeof dbPool, "query" | "update">;

/** Bring a token user's mirrored memberships up to date before they are read */
type MembershipRefresh = (user: {
  id: string;
  identityProviderId: string;
}) => Promise<void>;

/** Whether a raw credential is (claims to be) a personal access token */
export const isPersonalAccessToken = (token: string): boolean =>
  token.startsWith(PAT_PREFIX);

/**
 * Hash a plaintext token for storage or lookup.
 *
 * The plaintext is never stored; only this SHA-256 hex digest is persisted, and
 * incoming tokens are hashed the same way to look the row up.
 */
export const hashPersonalAccessToken = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

/** A freshly generated token and the values persisted alongside its hash */
export interface GeneratedPersonalAccessToken {
  /** Plaintext token, returned to the user exactly once */
  token: string;
  /** SHA-256 hex digest stored in the database */
  tokenHash: string;
  /** Short non-secret prefix stored for UI display */
  tokenPrefix: string;
}

/**
 * Generate a new personal access token.
 *
 * The token is `arbor_pat_` followed by a URL-safe, high-entropy random string
 * from 32 random bytes. Only the hash and a short display prefix are persisted.
 */
export const generatePersonalAccessToken = (): GeneratedPersonalAccessToken => {
  const random = randomBytes(32).toString("base64url");
  const token = `${PAT_PREFIX}${random}`;

  return {
    token,
    tokenHash: hashPersonalAccessToken(token),
    tokenPrefix: token.slice(0, PREFIX_DISPLAY_LENGTH),
  };
};

/** Arguments for minting a personal access token */
export interface CreatePersonalAccessTokenArgs {
  /** The authenticated user; null means unauthenticated (rejected) */
  observer: { id: string } | null;
  /** User-facing label */
  name: string;
  /** Optional lifetime in days; omit or null for a non-expiring token */
  expiresInDays?: number | null;
  /**
   * Optional lifetime in seconds, for short-lived service tokens. Takes
   * precedence over `expiresInDays`
   */
  expiresInSeconds?: number | null;
  /**
   * Organization a minted repository read token is bound to (see
   * `lib/auth/repositoryReadToken`). Only for a read token confined to exactly
   * one whole repository, never set by a user-facing path
   */
  boundOrganizationId?: string | null;
  /** Furthest operation the token may perform; defaults to "write" */
  permission?: "read" | "write";
  /**
   * Repositories to confine the token to, as whole repositories (no ref/path
   * limits). Shorthand for the common case; omit or pass an empty list to leave
   * the token unconfined. Ignored when `repositoryScopes` is provided.
   */
  repositoryIds?: string[] | null;
  /**
   * Per-repository confinement with ref and path patterns. Takes precedence over
   * `repositoryIds`. A pattern list of `null` (or omitted) leaves that dimension
   * unconfined within the repository.
   */
  repositoryScopes?: RepositoryScopeInput[] | null;
  /**
   * Scope of the credential making the request. A repository-confined token
   * may not mint tokens: the new token would carry its owner's full reach
   */
  callerScope?: TokenScope | null;
  /** Database surface used for the insert */
  db: Pick<typeof dbPool, "insert">;
}

/** A repository confinement as supplied to token creation */
export interface RepositoryScopeInput {
  repositoryId: string;
  refPatterns?: string[] | null;
  pathPatterns?: string[] | null;
}

/** Payload returned to the caller when a token is created */
export interface CreatedPersonalAccessTokenPayload {
  rowId: string;
  name: string;
  tokenPrefix: string;
  expiresAt: string | null;
  createdAt: string;
  permission: string;
  /** Plaintext token, returned exactly once */
  token: string;
}

/**
 * Mint a personal access token for the authenticated user.
 *
 * Ownership is pinned server-side: the row's userId is always the observer's
 * id. Unauthenticated callers are rejected. Only the token hash is persisted;
 * the plaintext is returned once in the payload.
 */
export const createPersonalAccessTokenRecord = async ({
  observer,
  name,
  expiresInDays,
  expiresInSeconds,
  boundOrganizationId,
  permission = "write",
  repositoryIds,
  repositoryScopes,
  callerScope,
  db,
}: CreatePersonalAccessTokenArgs): Promise<CreatedPersonalAccessTokenPayload> => {
  // Must be authenticated; never trust a client-supplied owner
  if (!observer) throw new Error("Unauthorized");

  // A confined token minting a token would escape its own confinement, the
  // same reason a confined token cannot create a repository (gateCreate)
  if (callerScope && callerScope.repositories !== null)
    throw new Error("A repository-confined token cannot create tokens");

  // Reject anything outside the supported set rather than storing it: an
  // unrecognized value would read as "not read" downstream and so would
  // silently grant write
  if (permission !== "read" && permission !== "write")
    throw new Error("Invalid permission");

  if (
    expiresInSeconds != null &&
    !(Number.isFinite(expiresInSeconds) && expiresInSeconds > 0)
  )
    throw new Error("Invalid lifetime");

  const lifetimeMs =
    expiresInSeconds != null
      ? expiresInSeconds * 1000
      : expiresInDays != null
        ? expiresInDays * MS_PER_DAY
        : null;
  const expiresAt =
    lifetimeMs != null ? new Date(Date.now() + lifetimeMs).toISOString() : null;

  // Naming repositories is what confines the token; writing no rows leaves it
  // unconfined, which is the behaviour of every token minted before scoping.
  // Structured scopes carry ref/path limits; the repositoryIds shorthand
  // confines to whole repositories (null patterns)
  const scopeRows: RepositoryScopeInput[] =
    repositoryScopes ??
    repositoryIds?.map((repositoryId) => ({ repositoryId })) ??
    [];

  // A binding grants read of private repositories on its own, so it is only
  // ever attached to a read token reaching exactly one whole repository
  if (
    boundOrganizationId != null &&
    (permission !== "read" ||
      scopeRows.length !== 1 ||
      scopeRows[0]?.refPatterns != null ||
      scopeRows[0]?.pathPatterns != null)
  )
    throw new Error("A bound token must read exactly one repository");

  const { token, tokenHash, tokenPrefix } = generatePersonalAccessToken();

  const [row] = await db
    .insert(personalAccessTokenTable)
    .values({
      userId: observer.id,
      name,
      tokenHash,
      tokenPrefix,
      expiresAt,
      permission,
      ...(boundOrganizationId != null ? { boundOrganizationId } : {}),
    })
    .returning();

  if (!row) throw new Error("Failed to create token");

  if (scopeRows.length) {
    await db.insert(personalAccessTokenRepositoryTable).values(
      scopeRows.map((scope) => ({
        personalAccessTokenId: row.id,
        repositoryId: scope.repositoryId,
        refPatterns: scope.refPatterns ?? null,
        pathPatterns: scope.pathPatterns ?? null,
      })),
    );
  }

  return {
    rowId: row.id,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    permission: row.permission,
    token,
  };
};

/** Shape of a token row that scope is derived from */
interface ScopableTokenRow {
  permission?: string | null;
  repositories?:
    | {
        repositoryId: string;
        refPatterns?: string[] | null;
        pathPatterns?: string[] | null;
      }[]
    | null;
}

/**
 * Derive a token's scope from its row.
 *
 * Both fields fall back to full authority when absent, so a token minted before
 * scoping existed is never silently narrowed. An empty repository whitelist
 * means "not confined" rather than "reaches nothing", because confinement is
 * expressed by naming repositories, and a token that reaches nothing would be
 * useless rather than safe. Per-repository `refPatterns` / `pathPatterns` of
 * `null` leave that dimension unconfined within the repository.
 */
const resolveTokenScope = (row: ScopableTokenRow): TokenScope => ({
  permission: row.permission === "read" ? "read" : "write",
  repositories: row.repositories?.length
    ? row.repositories.map(
        ({ repositoryId, refPatterns, pathPatterns }): RepositoryScope => ({
          repositoryId,
          refPatterns: refPatterns ?? null,
          pathPatterns: pathPatterns ?? null,
        }),
      )
    : null,
});

/**
 * Scope of a workspace-bound read token, or null when the token no longer
 * reads anything: it must be a read token confined to exactly one whole
 * repository (as minted), and that repository must still belong to the bound
 * organization, which must not be deleted. Fails closed on any other shape
 */
const resolveBoundTokenScope = async (
  row: ScopableTokenRow,
  boundOrganizationId: string,
  db: PatResolveDb,
): Promise<TokenScope | null> => {
  const [only, ...rest] = row.repositories ?? [];
  if (row.permission !== "read" || !only || rest.length) return null;
  if (only.refPatterns != null || only.pathPatterns != null) return null;

  const repository = await db.query.repositoryTable.findFirst({
    where: (table, { eq: eqOp }) => eqOp(table.id, only.repositoryId),
    columns: { organizationId: true },
    with: { organization: { columns: { deletedAt: true } } },
  });
  if (
    !repository ||
    repository.organizationId !== boundOrganizationId ||
    !repository.organization ||
    repository.organization.deletedAt
  )
    return null;

  return {
    permission: "read",
    repositories: [
      {
        repositoryId: only.repositoryId,
        refPatterns: null,
        pathPatterns: null,
      },
    ],
    boundOrganizationId,
  };
};

/**
 * Resolve an Arbor user from a personal access token.
 *
 * Hashes the token, looks up the matching `personal_access_token` row, rejects
 * a missing row or an expired token, then resolves the owning user. Updates
 * `lastUsedAt` best-effort (a failure there never blocks authentication).
 *
 * A PAT carries no IDP organization claims of its own, so `organizations` is
 * read from the membership mirror, written whenever this user resolves a
 * session token and checked against the workspace directory, in the
 * background, as the token is used (`refreshTokenUserMemberships`).
 * Membership older than the freshness
 * window is dropped, so a user removed from an organization upstream loses
 * cached access rather than keeping it indefinitely.
 *
 * @param token - Raw credential (the git Basic-auth password)
 * @param db - Database surface (defaults to the pool)
 * @param refreshMemberships - Seam for tests; defaults to the directory refresh
 * @returns The resolved user with empty org claims, or null when invalid
 * @throws AuthUnavailableError when the token could not be looked up
 */
export const resolveUserFromPat = async (
  token: string,
  db: PatResolveDb = dbPool,
  refreshMemberships: MembershipRefresh = refreshTokenUserMemberships,
): Promise<ResolvedUser | null> => {
  try {
    return await resolveUserFromPatOrThrow(token, db, refreshMemberships);
  } catch (err) {
    throw authUnavailable(err);
  }
};

/** `resolveUserFromPat`, except a lookup failure throws as it is */
export const resolveUserFromPatOrThrow = async (
  token: string,
  db: PatResolveDb = dbPool,
  refreshMemberships: MembershipRefresh = refreshTokenUserMemberships,
): Promise<ResolvedUser | null> => {
  if (!isPersonalAccessToken(token)) return null;

  const tokenHash = hashPersonalAccessToken(token);

  const row = await db.query.personalAccessTokenTable.findFirst({
    where: (table, { eq: eqOp }) => eqOp(table.tokenHash, tokenHash),
    with: { user: true, repositories: true },
  });

  if (!row?.user) return null;

  // A deleted account kept for its work never authenticates, not even with a
  // token created while its deletion was running
  if (isDeletedAccount(row.user)) return null;

  // Reject expired tokens
  if (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now())
    return null;

  // A workspace-bound read token is checked against where its repository
  // lives now, on every use, so moving the repository out of the workspace
  // revokes it before it expires
  const scope = row.boundOrganizationId
    ? await resolveBoundTokenScope(row, row.boundOrganizationId, db)
    : resolveTokenScope(row);
  if (!scope) return null;

  // Best-effort last-used stamp; never block auth on a write failure
  void db
    .update(personalAccessTokenTable)
    .set({ lastUsedAt: new Date().toISOString() })
    .where(eq(personalAccessTokenTable.id, row.id))
    .catch((err) =>
      console.warn("[Auth] PAT lastUsedAt update failed:", describeError(err)),
    );

  // A token carries no IDP claims, so organization membership comes from the
  // mirror written on session login and refreshed from the directory here
  // (see organizationMembership). Without this, org-membership-derived access
  // is unavailable to every token. A bound token acts on its binding alone,
  // never on its owner's memberships
  if (scope.boundOrganizationId) {
    return {
      user: row.user,
      organizations: [],
      scope,
      claimsSource: "mirror",
    };
  }
  // In the background: the refresh only ever drops, narrows, or keeps fresh
  // a membership the mirror already holds, never grants one, so nothing this
  // request reads has to wait on Warden. The next request sees its result
  void Promise.resolve()
    .then(() => refreshMemberships(row.user))
    .catch((err) =>
      console.warn(
        "[Auth] Workspace directory refresh failed:",
        describeError(err),
      ),
    );
  const organizations = await readOrganizationClaims(row.user.id, db);

  return { user: row.user, organizations, scope, claimsSource: "mirror" };
};
