import {
  AuthenticationError,
  OMNI_CLAIMS_NAMESPACE,
  createAccessTokenVerifier,
  createAuthQueryClient,
  extractOrgClaims,
  resolveAccessTokenMode,
} from "@omnidotdev/providers";
import { upsertActiveUser } from "@omnidotdev/providers/deleted-identity";
import { eq } from "drizzle-orm";
import { createRemoteJWKSet, decodeJwt } from "jose";

import { authUnavailable, isTokenRefused } from "lib/auth/authUnavailable";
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
import { describeError } from "lib/idp/deletionTransaction";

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
type UserUpsertDb = Pick<typeof dbPool, "update" | "transaction">;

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
  // Without a handle, a neutral one from the identity id, never the email:
  // the username is permanent and public (it names repository paths)
  const username =
    claims.preferred_username?.trim() || `user-${claims.sub.slice(0, 8)}`;

  return {
    identityProviderId: claims.sub,
    name: claims.name?.trim() || username,
    username,
    avatarUrl: claims.picture?.trim() || null,
    email: claims.email,
  };
};

/**
 * What an access token is made of: visible ASCII. Anything else (a password
 * typed where a token belongs) was never issued, and cannot even be sent to
 * the identity provider in a header
 */
const ACCESS_TOKEN_PATTERN = /^[\x21-\x7e]+$/;

/**
 * Whether the database answered that it cannot store a row's values (SQLSTATE
 * classes 22 and 23), such as an email another account still holds. An answer,
 * unlike an outage: trying again gives the same one
 */
const isValueRefused = (err: unknown): boolean =>
  /^2[23]/.test(String(describeError(err).code ?? ""));

/** The refusal of a sign-in whose claims cannot be stored as an account */
const accountConflict = () =>
  new AuthenticationError(
    "The account's details conflict with another account",
    "ACCOUNT_CONFLICT",
  );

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

/**
 * The usernames a new account falls back to when another row still holds its
 * handle, in order: the handle with a short suffix from its identity provider
 * id, then with the whole id
 */
const usernameFallbacks = (handle: string, identityProviderId: string) => [
  `${handle}-${identityProviderId.slice(0, 8)}`,
  `${handle}-${identityProviderId}`,
];

/**
 * Insert or refresh the user row for a person's claims.
 *
 * The username is set once, when the account is first created, and never
 * rewritten by a sign-in: it is the owner segment of the storage path of
 * every repository the account owns (`{username}/{slug}`), so changing it
 * would have to move all of them. If the person's identity provider handle
 * changes later, Arbor keeps the one it has. Name, email and photo refresh on
 * every sign-in.
 *
 * Usernames are unique, but Arbor's copy of a handle can lag the identity
 * provider: a row can still hold a handle its owner has since given up, and
 * someone else has claimed. Refusing the sign-in would lock the new holder
 * out for good, so a new account whose handle is taken is created under a
 * suffix from its own id. Logged (ids only), since it means a handle needs a
 * look.
 *
 * An existing user is refreshed with no identity lock: `user.deleted` records
 * the account and removes (or anonymizes, under a new identity) its user in one
 * transaction, so a user found here belongs to an account not yet deleted.
 * Every path that creates a user row must go through `upsertActiveUser`, or
 * this lookup would let a deleted account back in
 * @returns The user, or null when the account was deleted
 * @throws AuthenticationError when no username is free for the account
 */
const upsertUser = async (
  db: UserUpsertDb,
  insertedUser: InsertUser,
): Promise<SelectUser | null> => {
  const { identityProviderId, username, ...rest } = insertedUser;
  // Never the username, see above
  const refreshed = () => ({ ...rest, updatedAt: new Date().toISOString() });

  const [existing] = await db
    .update(userTable)
    .set(refreshed())
    .where(eq(userTable.identityProviderId, identityProviderId))
    .returning();
  if (existing) return existing;

  for (const candidate of [
    username,
    ...usernameFallbacks(username, identityProviderId),
  ]) {
    try {
      // Created under the identity lock shared with `user.deleted`, and refused
      // once the account was deleted, since its token can outlive the deletion.
      // A taken username is caught out here, after the transaction rolled back
      return await upsertActiveUser(
        db as typeof dbPool,
        identityProviderId,
        async (tx) => {
          const [user] = await tx
            .insert(userTable)
            .values({ ...insertedUser, username: candidate })
            .onConflictDoUpdate({
              target: userTable.identityProviderId,
              set: refreshed(),
            })
            .returning();
          if (!user) throw new Error("The user was not written");
          return user;
        },
      );
    } catch (err) {
      if (!isUsernameConflict(err)) throw err;
      console.warn(
        JSON.stringify({
          type: "username_conflict",
          identityProviderId,
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }

  throw accountConflict();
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
 * @throws AuthUnavailableError when the token could not be checked
 */
export const resolveUserFromToken = async (
  accessToken: string | null | undefined,
  db: UserUpsertDb = dbPool,
  verify: VerifyAccessToken = verifyArborAccessToken,
): Promise<ResolvedUser | null> => {
  try {
    if (!accessToken) return null;

    if (!ACCESS_TOKEN_PATTERN.test(accessToken))
      throw new AuthenticationError(
        "Not an access token",
        "MALFORMED_ACCESS_TOKEN",
      );

    const claims = await verify(accessToken);

    if (!claims.email)
      throw new AuthenticationError(
        "Missing required 'email' claim",
        "MISSING_EMAIL_CLAIM",
      );

    const organizations = extractOrgClaims(claims);

    const insertedUser = userFromClaims({ ...claims, email: claims.email });

    const user = await upsertUser(db, insertedUser).catch((err: unknown) => {
      if (!isValueRefused(err)) throw err;
      // The code only: the error's message can hold row values
      console.warn("[Auth] The account's details could not be stored", {
        identityProviderId: insertedUser.identityProviderId,
        ...describeError(err),
      });
      throw accountConflict();
    });

    if (!user) {
      console.warn("[Auth] Sign-in refused: the account was deleted");
      return null;
    }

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
    if (!isTokenRefused(err)) throw authUnavailable(err);
    if (err instanceof AuthenticationError)
      console.error("[Auth] Token refused:", describeError(err).error);

    return null;
  }
};
