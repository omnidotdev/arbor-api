import {
  ACCESS_TOKEN_ERROR,
  AuthenticationError,
  createAccessTokenVerifier,
  createAuthQueryClient,
  isJwtFormat,
} from "@omnidotdev/providers";
import { createRemoteJWKSet, decodeJwt } from "jose";

import type { UserInfoClaims } from "@omnidotdev/providers";
import type { QueryClient } from "@tanstack/query-core";
import type { JWTVerifyGetKey } from "jose";

/**
 * Gatekeeper access token checks.
 *
 * Gatekeeper signs every product's tokens with the same keys, so a signature
 * and issuer check alone accepts a token minted for any Omni API, including one
 * a person approved for a third-party app on another product. A JWT must
 * therefore name this API in its audience. Opaque tokens carry no audience and
 * are validated by userinfo: Gatekeeper issues them only to first-party
 * clients without a registered resource, such as arbor-app
 */

/**
 * `log` accepts a JWT whose audience names another API the old way
 * (signature, issuer, userinfo) and logs it, so a rollout can confirm no real
 * caller depends on it; `enforce` refuses it
 */
export type AudienceMode = "log" | "enforce";

/** Arbor's own resource identifier, the audience its JWTs carry */
const DEFAULT_AUDIENCE = "https://api.arbor.omni.dev";

/**
 * Parse a comma-separated audience list, falling back when it names none
 * @param value - Raw `AUTH_AUDIENCE`
 * @param fallback - Audience used when the value is unset or empty
 */
export const parseAudiences = (
  value: string | undefined,
  fallback: string = DEFAULT_AUDIENCE,
): string[] => {
  const audiences = (value ?? "")
    .split(",")
    .map((audience) => audience.trim())
    .filter((audience) => audience.length > 0);

  return audiences.length > 0 ? audiences : [fallback];
};

/**
 * Parse `AUTH_AUDIENCE_MODE`. Anything but `enforce` is `log`
 * @param value - Raw `AUTH_AUDIENCE_MODE`
 */
export const parseAudienceMode = (value: string | undefined): AudienceMode =>
  value?.trim().toLowerCase() === "enforce" ? "enforce" : "log";

interface AccessTokenCheckConfig {
  /** Gatekeeper base URL, also the expected issuer */
  authBaseUrl: string;
  /** Audiences a JWT access token presented to Arbor may carry */
  audience: readonly string[];
  mode: AudienceMode;
  /** Userinfo cache (defaults to a new one, claims reused for 30 seconds) */
  queryClient?: QueryClient;
  /** Key set override (tests) */
  jwks?: JWTVerifyGetKey;
  /** Fetch override (tests) */
  fetch?: typeof fetch;
  /** Warning sink (defaults to `console.warn`) */
  warn?: (message: string) => void;
}

export interface AccessTokenCheck {
  /**
   * Verify a bearer token presented to Arbor and resolve its userinfo claims
   * @throws {AuthenticationError} When the token is refused or cannot be checked
   */
  verify: (token: string) => Promise<UserInfoClaims>;
  /**
   * Verify a member token a first-party product relayed. With an audience the
   * JWT must carry it; with none, any Gatekeeper access token is checked by
   * signature, issuer and userinfo, as before audiences were pinned
   * @throws {AuthenticationError} When the token is refused or cannot be checked
   */
  verifyRelayed: (
    token: string,
    audience: string | null,
  ) => Promise<UserInfoClaims>;
}

/** The audiences a JWT names, without verifying it */
const readAudiences = (token: string): { aud: string[]; azp: unknown } => {
  try {
    const { aud, azp } = decodeJwt(token);

    return {
      aud: (Array.isArray(aud) ? aud : [aud]).filter(
        (value): value is string => typeof value === "string",
      ),
      azp,
    };
  } catch {
    throw new AuthenticationError(
      "Access token cannot be decoded",
      ACCESS_TOKEN_ERROR.invalidToken,
    );
  }
};

/**
 * Create the Gatekeeper access token checks Arbor runs on a bearer token
 * @param config - Identity provider, accepted audiences and rollout mode
 */
export const createAccessTokenCheck = (
  config: AccessTokenCheckConfig,
): AccessTokenCheck => {
  const queryClient = config.queryClient ?? createAuthQueryClient();
  const warn = config.warn ?? ((message: string) => console.warn(message));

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

  const verifierFor = (audience: readonly string[]) =>
    createAccessTokenVerifier({
      authBaseUrl: config.authBaseUrl,
      audience,
      queryClient,
      jwks,
      fetch: config.fetch,
    });

  const own = verifierFor(config.audience);

  /**
   * Signature, issuer and `scope` for a JWT of any audience, then userinfo.
   * The check every Gatekeeper token passed before audiences were enforced
   */
  const verifyAnyAudience = async (token: string): Promise<UserInfoClaims> => {
    if (!isJwtFormat(token)) return (await own.verify(token)).claims;

    return (await verifierFor(readAudiences(token).aud).verify(token)).claims;
  };

  const verify = async (token: string): Promise<UserInfoClaims> => {
    try {
      return (await own.verify(token)).claims;
    } catch (err) {
      if (
        config.mode !== "log" ||
        !(err instanceof AuthenticationError) ||
        err.code !== ACCESS_TOKEN_ERROR.invalidAudience
      )
        throw err;

      // Signature and issuer already passed: only the audience is foreign
      const { aud, azp } = readAudiences(token);
      warn(
        `[Auth] Accepted an access token for another audience (AUTH_AUDIENCE_MODE=log): aud=${JSON.stringify(aud)} azp=${JSON.stringify(azp ?? null)}`,
      );

      return verifyAnyAudience(token);
    }
  };

  const verifyRelayed = async (
    token: string,
    audience: string | null,
  ): Promise<UserInfoClaims> =>
    audience
      ? (await verifierFor([audience]).verify(token)).claims
      : verifyAnyAudience(token);

  return { verify, verifyRelayed };
};
