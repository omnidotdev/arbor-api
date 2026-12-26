import {
  AuthenticationError,
  OMNI_CLAIMS_NAMESPACE,
  createAccessTokenVerifier,
  createAuthQueryClient,
  extractOrgClaims,
  resolveAccessTokenMode,
} from "@omnidotdev/providers";
import { createRemoteJWKSet, decodeJwt } from "jose";

import { syncOrganizationMemberships } from "lib/auth/organizationMembership";
import { UNRESTRICTED_SCOPE } from "lib/auth/tokenScope";
import {
  AUTH_AUDIENCE,
  AUTH_AUDIENCE_MODE,
  AUTH_BASE_URL,
  AUTH_CLIENT_IDS,
} from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import { userTable } from "lib/db/schema";
import {
  changeUsername,
  usernameFallbacks,
  usernameStandsFor,
} from "lib/idp/usernameChange";

import type {
  AccessTokenVerifier,
  OrganizationClaim,
} from "@omnidotdev/providers";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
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

/** Check a bearer token and resolve its userinfo claims, throwing when refused */
export type VerifyAccessToken = (token: string) => Promise<UserInfoClaims>;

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

/** Arbor's own resource identifier, the audience its JWTs carry */
const DEFAULT_AUDIENCE = "https://api.arbor.omni.dev";

/** Most relayed member token checks kept at once */
const MAX_RELAYED_VERIFIERS = 32;

/**
 * The audiences in a comma-separated `AUTH_AUDIENCE`, or Arbor's own when it
 * names none
 * @param value - Raw `AUTH_AUDIENCE`
 */
const parseAudiences = (value: string | undefined): string[] => {
  const audiences = (value ?? "")
    .split(",")
    .map((audience) => audience.trim())
    .filter((audience) => audience.length > 0);

  return audiences.length > 0 ? audiences : [DEFAULT_AUDIENCE];
};

interface ArborTokenChecksConfig {
  /** Gatekeeper base URL, also the expected issuer */
  authBaseUrl: string;
  /** Comma-separated `AUTH_AUDIENCE` (defaults to Arbor's own URL) */
  audience?: string;
  /** Comma-separated `AUTH_CLIENT_IDS` */
  clientIds?: string;
  /** Raw `AUTH_AUDIENCE_MODE` (unset means `log`) */
  mode?: string;
  /** Key set override (tests) */
  jwks?: JWTVerifyGetKey;
  /** Fetch override (tests) */
  fetch?: typeof fetch;
  /** Logger override (tests) */
  logger?: Pick<Console, "info" | "warn">;
}

export interface ArborTokenChecks {
  /**
   * Verify a bearer token presented to Arbor: a JWT must name Arbor in its
   * audience and an opaque token must come from Arbor's own client (see
   * `AUTH_AUDIENCE_MODE` for the rollout)
   */
  verify: VerifyAccessToken;
  /**
   * Verify a member token a first-party product relayed, in the same mode as
   * Arbor's own tokens. With an audience the JWT must carry it; with none,
   * any Gatekeeper access token is checked by signature, issuer, `scope` and
   * userinfo, as before audiences were pinned
   */
  verifyRelayed: (audience: string | null) => VerifyAccessToken;
}

/**
 * Create Arbor's Gatekeeper token checks. Userinfo claims are cached per token
 * for 30 seconds, so a token the identity provider stops honoring (expired, or
 * revoked at sign-out) stops authenticating within 30 seconds, and a short
 * identity provider outage serves a token's last verified claims for up to 5
 * minutes
 * @param config - Identity provider and Arbor's token policy
 */
export const createArborTokenChecks = (
  config: ArborTokenChecksConfig,
): ArborTokenChecks => {
  const queryClient = createAuthQueryClient();

  // One key set for every verifier, so keys are fetched and cached once
  let remoteJwks: JWTVerifyGetKey | undefined;
  const jwks: JWTVerifyGetKey =
    config.jwks ??
    ((...args) => {
      remoteJwks ??= createRemoteJWKSet(
        new URL(`${config.authBaseUrl.replace(/\/+$/, "")}/jwks`),
      );
      return remoteJwks(...args);
    });

  const shared = {
    authBaseUrl: config.authBaseUrl,
    queryClient,
    jwks,
    fetch: config.fetch,
    logger: config.logger,
  };

  const mode = resolveAccessTokenMode(config.mode);

  const own = createAccessTokenVerifier({
    ...shared,
    audience: parseAudiences(config.audience),
    clientIds: config.clientIds,
    mode,
  });

  // Relayed member token checks by audience, in the same mode as Arbor's own,
  // so `log` refuses no more than before. Only product service users reach
  // them, so a handful of audiences ever appear; the bound is a backstop
  const relayed = new Map<string, AccessTokenVerifier>();

  /** The check for a relayed member token issued to `audience` */
  const relayedVerifier = (audience: string | string[]) => {
    const key = [audience].flat().sort().join(" ");
    let verifier = relayed.get(key);

    if (!verifier) {
      if (relayed.size >= MAX_RELAYED_VERIFIERS) relayed.clear();
      // A relayed member token was issued to the relaying product's client,
      // never Arbor's, so an opaque one is accepted from any client, as before
      verifier = createAccessTokenVerifier({
        ...shared,
        audience,
        mode,
        opaqueClients: "any",
      });
      relayed.set(key, verifier);
    }

    return verifier;
  };

  /** The audiences a JWT names, read before it is verified */
  const audiencesOf = (token: string): string[] => {
    // An opaque token carries none and is checked by userinfo alone
    if (token.split(".").length !== 3) return [];

    try {
      const { aud } = decodeJwt(token);
      return (Array.isArray(aud) ? aud : [aud]).filter(
        (value): value is string => typeof value === "string",
      );
    } catch {
      return [];
    }
  };

  return {
    verify: async (token) => (await own.verify(token)).claims,
    verifyRelayed: (audience) => async (token) =>
      (await relayedVerifier(audience ?? audiencesOf(token)).verify(token))
        .claims,
  };
};

/**
 * Arbor's token checks from env, created on first use so build scripts load
 * this module without AUTH_BASE_URL
 */
let arborTokenChecks: ArborTokenChecks | null = null;

const getArborTokenChecks = (): ArborTokenChecks => {
  if (!AUTH_BASE_URL) {
    throw new AuthenticationError(
      "AUTH_BASE_URL is not configured",
      "AUTH_CONFIG_MISSING",
    );
  }

  arborTokenChecks ??= createArborTokenChecks({
    authBaseUrl: AUTH_BASE_URL,
    audience: AUTH_AUDIENCE,
    clientIds: AUTH_CLIENT_IDS,
    mode: AUTH_AUDIENCE_MODE,
    // Late-bound so the fetch in use at call time answers
    fetch: ((...args: Parameters<typeof fetch>) =>
      globalThis.fetch(...args)) as typeof fetch,
  });

  return arborTokenChecks;
};

const verifyArborAccessToken: VerifyAccessToken = (token) =>
  getArborTokenChecks().verify(token);

/**
 * A verifier for a member token a first-party product relayed: issued to the
 * product's pinned audience, or any Gatekeeper access token when it pins none
 * @param audience - The product's member token audience, if pinned
 */
export const verifyRelayedMemberToken =
  (audience: string | null): VerifyAccessToken =>
  (token) =>
    getArborTokenChecks().verifyRelayed(audience)(token);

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

/** Whether a database error is the username's unique index refusing a value */
const isUsernameConflict = (err: unknown): boolean => {
  const error = err as {
    code?: unknown;
    constraint?: unknown;
    cause?: { code?: unknown; constraint?: unknown };
  } | null;
  const code = error?.code ?? error?.cause?.code;
  const constraint = String(
    error?.constraint ?? error?.cause?.constraint ?? "",
  );
  return code === "23505" && constraint.includes("username");
};

/** Move an account to a new handle, storage and all; see `changeUsername` */
type RenameUser = (
  userId: string,
  handle: string,
  identityProviderId: string,
) => Promise<string | null>;

/**
 * Insert or refresh the user row for a person's claims.
 *
 * The username is the owner segment of every storage path the account owns,
 * so a refresh never writes it: a changed handle goes through
 * `changeUsername`, which moves the storage and keeps the old paths as
 * redirects. Usernames are unique, but Arbor's copy of a handle can lag the
 * identity provider: a row can still hold a handle its owner has since given
 * up, and someone else has claimed. Refusing the sign-in would lock the new
 * holder out for good, so a new account whose handle is taken is created
 * under a suffix from its own id, and keeps that suffixed username on later
 * sign-ins. Logged (ids only), since it means a handle needs a look
 */
const upsertUser = async (
  db: UserUpsertDb,
  insertedUser: InsertUser,
  rename: RenameUser,
) => {
  const { identityProviderId, username, ...rest } = insertedUser;

  for (const candidate of [
    username,
    ...usernameFallbacks(username, identityProviderId),
  ]) {
    let user: SelectUser | undefined;
    try {
      [user] = await db
        .insert(userTable)
        .values({ ...insertedUser, username: candidate })
        .onConflictDoUpdate({
          target: userTable.identityProviderId,
          // Never the username, see above
          set: { ...rest, updatedAt: new Date().toISOString() },
        })
        .returning();
    } catch (err) {
      if (!isUsernameConflict(err)) throw err;
      console.warn(
        JSON.stringify({
          type: "username_conflict",
          identityProviderId,
          timestamp: new Date().toISOString(),
        }),
      );
      continue;
    }

    if (
      user &&
      !usernameStandsFor(user.username, username, identityProviderId)
    ) {
      const renamed = await rename(user.id, username, identityProviderId);
      if (renamed) return { ...user, username: renamed };
    }
    return user;
  }

  return undefined;
};

/**
 * Resolve an Arbor user (and their organization claims) from a raw access token.
 *
 * Framework-agnostic core shared by the GraphQL authentication plugin and the
 * Smart-HTTP git access layer. Checks the token with `verify` (by default
 * Arbor's own audience check and Gatekeeper's userinfo endpoint), then upserts
 * the resulting identity into the `user` table.
 *
 * @param accessToken - Raw bearer access token (no scheme prefix)
 * @param db - Database surface used for the user upsert (defaults to the pool)
 * @param verify - Token check (defaults to `verifyArborAccessToken`)
 * @returns The resolved user with org claims, or null when invalid/absent
 */
export const resolveUserFromToken = async (
  accessToken: string | null | undefined,
  db: UserUpsertDb = dbPool,
  verify: VerifyAccessToken = verifyArborAccessToken,
  rename: RenameUser = (userId, handle, identityProviderId) =>
    changeUsername(dbPool, userId, handle, identityProviderId),
): Promise<ResolvedUser | null> => {
  try {
    if (!accessToken) return null;

    const claims = await verify(accessToken);

    if (!claims.email)
      throw new AuthenticationError(
        "Missing required 'email' claim",
        "MISSING_EMAIL_CLAIM",
      );

    const organizations = extractOrgClaims(claims);

    const insertedUser = userFromClaims({ ...claims, email: claims.email });

    const user = await upsertUser(db, insertedUser, rename);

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
