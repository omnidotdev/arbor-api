import { createRemoteJWKSet, jwtVerify } from "jose";

import {
  resolveUserFromToken,
  verifyRelayedMemberToken,
} from "lib/auth/resolveUserFromToken";
import { memberTokenAudienceFor } from "lib/auth/serviceUsers";
import { AUTH_BASE_URL } from "lib/config/env.config";

import type { ResolvedUser } from "lib/auth/resolveUserFromToken";

/**
 * Member tokens relayed by a first-party product.
 *
 * A product acting for a member (creating a workspace repository, granting
 * itself a repository) presents the member's own access token in
 * `X-Arbor-Member-Token`. Gatekeeper signs every product's tokens with the
 * same keys, so a product whose definition pins `memberTokenAudience` gets a
 * member resolved only from a token issued to that audience: a token the
 * member holds for another Omni product cannot be relayed through it. Opaque
 * tokens carry no audience and are refused for such a product. A product that
 * pins no audience relays whatever its own API accepted, so its member token
 * is checked by signature, issuer and userinfo, not against Arbor's audience
 */

/** Header carrying the member's access token on a product's request */
const MEMBER_TOKEN_HEADER = "x-arbor-member-token";

/** The member token on a request, without a `Bearer` prefix, or null */
export const readMemberToken = (request: Request | undefined): string | null =>
  request?.headers
    .get(MEMBER_TOKEN_HEADER)
    ?.replace(/^Bearer(\s+|$)/i, "")
    .trim() || null;

let JWKS: ReturnType<typeof createRemoteJWKSet> | null = null;

/**
 * Verify a token is a Gatekeeper JWT issued to `audience`. Throws otherwise
 */
const verifyMemberTokenAudience = async (
  token: string,
  audience: string,
): Promise<void> => {
  if (!AUTH_BASE_URL) throw new Error("AUTH_BASE_URL is not configured");
  if (token.split(".").length !== 3) {
    throw new Error("Token carries no audience");
  }

  JWKS ??= createRemoteJWKSet(
    new URL(`${AUTH_BASE_URL}/.well-known/jwks.json`),
  );
  await jwtVerify(token, JWKS, { audience, issuer: AUTH_BASE_URL });
};

interface ResolveProductMemberSeams {
  /** Defaults to identity-provider token resolution */
  resolveMember?: (token: string) => Promise<ResolvedUser | null>;
  /** Defaults to `verifyMemberTokenAudience` */
  verifyAudience?: (token: string, audience: string) => Promise<void>;
}

/**
 * Resolve the member behind a token a product relayed, enforcing the
 * product's pinned audience first. Null when the audience does not match (or
 * cannot be verified) or the token does not resolve. Fails closed
 */
export const resolveProductMember = async (
  observer: { identityProviderId: string } | null,
  token: string,
  seams: ResolveProductMemberSeams = {},
): Promise<ResolvedUser | null> => {
  const audience = memberTokenAudienceFor(observer);
  const {
    resolveMember = (t) =>
      resolveUserFromToken(t, undefined, verifyRelayedMemberToken(audience)),
    verifyAudience = verifyMemberTokenAudience,
  } = seams;

  if (audience) {
    try {
      await verifyAudience(token, audience);
    } catch (err) {
      console.warn(
        "[Auth] Member token refused for its audience:",
        err instanceof Error ? err.message : "unknown error",
      );
      return null;
    }
  }

  return resolveMember(token);
};
