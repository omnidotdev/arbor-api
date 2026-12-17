import { OMNI_CLAIMS_NAMESPACE, extractOrgClaims } from "@omnidotdev/providers";
import { QueryClient } from "@tanstack/query-core";
import { createRemoteJWKSet, jwtVerify } from "jose";
import ms from "ms";

import { syncOrganizationMemberships } from "lib/auth/organizationMembership";
import { UNRESTRICTED_SCOPE } from "lib/auth/tokenScope";
import { fetchWithOutageGrace } from "lib/auth/userInfoOutage";
import { AUTH_BASE_URL } from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import { userTable } from "lib/db/schema";

import type { OrganizationClaim } from "@omnidotdev/providers";
import type { JWTPayload } from "jose";
import type { TokenScope } from "lib/auth/tokenScope";
import type { InsertUser, SelectUser } from "lib/db/schema";

/**
 * Database surface required to upsert a user.
 * Kept minimal so callers (and tests) can inject a stub.
 */
type UserUpsertDb = Pick<typeof dbPool, "insert">;

interface UserInfoClaims extends JWTPayload {
  sub: string;
  /** The person's Omni account name */
  name?: string;
  preferred_username?: string;
  /** The person's Omni account photo */
  picture?: string;
  email?: string;
  [key: string]: unknown;
}

class AuthenticationError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "AuthenticationError";
    this.code = code;
  }
}

/**
 * Where a caller's organization claims came from. `identity`: the identity
 * provider vouched for them on this request (a signed-in session token).
 * `mirror`: they were read from Arbor's membership mirror, as for every
 * personal access token and Arbor-minted token, which carry no claims of
 * their own. Only identity claims may be written back into the mirror: a
 * mirror-sourced write would let a token re-create a membership a removal had
 * just deleted, stamped as if a session had confirmed it
 */
export type ClaimsSource = "identity" | "mirror";

/** Result of resolving an access token to an Arbor user */
export interface ResolvedUser {
  user: SelectUser;
  organizations: OrganizationClaim[];
  /** Where `organizations` came from (see `ClaimsSource`) */
  claimsSource: ClaimsSource;
  /**
   * How far the presented credential may go. An IDP session token carries the
   * user's full authority; a personal access token may be narrower (see
   * `resolveUserFromPat`), so every consumer must gate on this rather than on
   * the user alone.
   */
  scope: TokenScope;
}

/**
 * Userinfo claims are cached per token for 30 seconds and dropped a minute
 * after their last fetch, so a token the IDP stops honoring (expired, or
 * revoked at sign-out) stops authenticating within 30 seconds
 */
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      staleTime: ms("30s"),
      gcTime: ms("1m"),
    },
  },
});

/**
 * Remote JWKS for verifying JWT signatures from Gatekeeper.
 * jose's createRemoteJWKSet handles caching and key rotation automatically.
 * Lazily initialized to avoid errors during build scripts when AUTH_BASE_URL is not set.
 * @see https://www.better-auth.com/docs/plugins/jwt
 */
let JWKS: ReturnType<typeof createRemoteJWKSet> | null = null;

const getJWKS = () => {
  if (!JWKS) {
    if (!AUTH_BASE_URL) {
      throw new AuthenticationError(
        "AUTH_BASE_URL is not configured",
        "AUTH_CONFIG_MISSING",
      );
    }
    JWKS = createRemoteJWKSet(
      new URL(`${AUTH_BASE_URL}/.well-known/jwks.json`),
    );
  }
  return JWKS;
};

/**
 * Verify JWT signature using Gatekeeper's JWKS endpoint.
 * Returns the verified payload or throws an error.
 */
const verifyAccessToken = async (token: string): Promise<UserInfoClaims> => {
  const { payload } = await jwtVerify(token, getJWKS(), {
    issuer: AUTH_BASE_URL,
  });

  if (!payload.sub) {
    throw new AuthenticationError(
      "Missing required 'sub' claim",
      "MISSING_SUB_CLAIM",
    );
  }

  return payload as UserInfoClaims;
};

/**
 * Validate token claims.
 */
const validateClaims = (claims: UserInfoClaims): void => {
  const now = Math.floor(Date.now() / 1000);

  // validate `exp`
  if (claims.exp !== undefined && claims.exp < now)
    throw new AuthenticationError("Token has expired", "TOKEN_EXPIRED");

  // validate `iat` (reject tokens issued in the future with clock skew allowance)
  if (claims.iat !== undefined && claims.iat > now + ms("1m"))
    throw new AuthenticationError(
      "Token issued in the future",
      "INVALID_TOKEN_IAT",
    );

  // validate issuer
  if (AUTH_BASE_URL && claims.iss !== undefined && claims.iss !== AUTH_BASE_URL)
    throw new AuthenticationError(
      "Token issuer mismatch",
      "INVALID_TOKEN_ISSUER",
    );
};

/**
 * Fetch and validate user claims from the IDP userinfo endpoint.
 * This is the authoritative validation of an opaque or JWT access token.
 */
const fetchUserInfoClaims = async (
  accessToken: string,
): Promise<UserInfoClaims | null> => {
  // Better Auth OIDC access tokens are opaque tokens, not JWTs.
  // Validation is done via the userinfo endpoint which verifies the token server-side.
  // If the access token looks like a JWT (3 dot-separated parts), we can optionally
  // verify it for additional security, but this is not required.
  const isJwtFormat = accessToken.split(".").length === 3;
  if (isJwtFormat) {
    try {
      const verifiedPayload = await verifyAccessToken(accessToken);
      validateClaims(verifiedPayload);
    } catch (jwtError) {
      // JWT verification failed - this is expected for opaque tokens
      // Continue with userinfo validation which will definitively validate the token
      console.warn(
        "[Auth] JWT verification skipped (opaque token):",
        jwtError instanceof Error ? jwtError.message : jwtError,
      );
    }
  }

  // Fetch user claims from userinfo endpoint - this validates the access token
  // and provides the authoritative user identity claims. fetchQuery honors
  // staleTime; ensureQueryData would serve the cached claims for the life of
  // the process (queries are never garbage collected on a server by default),
  // so an expired or revoked token would keep authenticating
  const claims = await fetchWithOutageGrace(queryClient, {
    queryKey: ["UserInfo", { accessToken }],
    queryFn: async () => {
      const response = await fetch(`${AUTH_BASE_URL}/oauth2/userinfo`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        throw new AuthenticationError(
          `Userinfo request failed (${response.status})`,
          "USERINFO_FAILED",
        );
      }

      const userInfoClaims: UserInfoClaims = await response.json();

      return userInfoClaims;
    },
  });

  return claims ?? null;
};

/**
 * The user row for a person's userinfo claims. Name and photo mirror their
 * Omni account and refresh on every sign-in, so comments and reviews show the
 * person (their real name, not their handle) and their current photo
 */
export const userFromClaims = (
  claims: UserInfoClaims & { email: string },
): InsertUser => {
  const username = claims.preferred_username ?? claims.email;

  return {
    identityProviderId: claims.sub,
    name: claims.name?.trim() || username,
    username,
    avatarUrl: claims.picture?.trim() || null,
    email: claims.email,
  };
};

/**
 * Resolve an Arbor user (and their organization claims) from a raw access token.
 *
 * Framework-agnostic core shared by the GraphQL authentication plugin and the
 * Smart-HTTP git access layer. Validates the token via Gatekeeper's userinfo
 * endpoint (and optional JWKS signature verification for JWT-format tokens),
 * then upserts the resulting identity into the `user` table.
 *
 * @param accessToken - Raw bearer access token (no scheme prefix)
 * @param db - Database surface used for the user upsert (defaults to the pool)
 * @returns The resolved user with org claims, or null when invalid/absent
 */
export const resolveUserFromToken = async (
  accessToken: string | null | undefined,
  db: UserUpsertDb = dbPool,
): Promise<ResolvedUser | null> => {
  try {
    if (!accessToken) return null;

    const claims = await fetchUserInfoClaims(accessToken);

    if (!claims) {
      throw new AuthenticationError(
        "Invalid access token or request failed",
        "INVALID_CLAIMS",
      );
    }

    if (!claims.email)
      throw new AuthenticationError(
        "Missing required 'email' claim",
        "MISSING_EMAIL_CLAIM",
      );

    const organizations = extractOrgClaims(claims);

    const insertedUser = userFromClaims({ ...claims, email: claims.email });

    const { identityProviderId, ...rest } = insertedUser;

    const [user] = await db
      .insert(userTable)
      .values(insertedUser)
      .onConflictDoUpdate({
        target: userTable.identityProviderId,
        set: {
          ...rest,
          updatedAt: new Date().toISOString(),
        },
      })
      .returning();

    if (!user) return null;

    // Mirror membership so a personal access token, which carries no claims,
    // can still act on this user's organization repositories, and drop the
    // workspaces the user has left. A session with no organization claim at
    // all proves nothing about membership, so it prunes nothing. Fire and
    // forget: authentication must not depend on the mirror
    void syncOrganizationMemberships(
      user.id,
      Array.isArray(claims[OMNI_CLAIMS_NAMESPACE]) ? organizations : null,
      dbPool,
    );

    // A session token from the IDP carries the user's full authority
    return {
      user,
      organizations,
      scope: UNRESTRICTED_SCOPE,
      claimsSource: "identity",
    };
  } catch (err) {
    if (err instanceof AuthenticationError) {
      console.error(`[Auth] ${err.code}: ${err.message}`);
    } else {
      console.error("[Auth] Unexpected error:", err);
    }

    return null;
  }
};
