import { Elysia, t } from "elysia";

import {
  isPersonalAccessToken,
  resolveUserFromPatOrThrow,
} from "lib/auth/personalAccessToken";
import { mintRepositoryReadToken } from "lib/auth/repositoryReadToken";
import errorHandler from "lib/errors/errorHandler";
import describeError from "lib/logging/describeError";

import type {
  MintRepositoryReadTokenArgs,
  MintRepositoryReadTokenResult,
  ReadTokenMinter,
  RepositoryReadTokenErrorCode,
} from "lib/auth/repositoryReadToken";

/** HTTP status for each refusal, so a caller can tell retryable from final */
const ERROR_STATUS: Record<RepositoryReadTokenErrorCode, number> = {
  UNAUTHENTICATED: 401,
  BAD_USER_INPUT: 400,
  NOT_FOUND: 404,
};

/** Challenge sent with every 401 */
const BEARER_REALM = 'Bearer realm="Arbor"';

/** Minimal shape of Elysia's `set` the handler writes */
interface RouteSet {
  status?: number | string;
  headers: Record<string, string | number>;
}

type MintRequest = Pick<
  MintRepositoryReadTokenArgs,
  "caller" | "owner" | "repo" | "organizationId" | "ttlSeconds"
>;

export interface InternalRouteDeps {
  /** Resolve the calling service from `Authorization: Bearer <token>` */
  authenticate?: (request: Request) => Promise<ReadTokenMinter | null>;
  mint?: (args: MintRequest) => Promise<MintRepositoryReadTokenResult>;
}

/**
 * Resolve a service caller from its personal access token. Only a token is
 * accepted: an identity-provider session never reaches the minting check, and
 * an unknown, expired, or revoked token resolves to null. A lookup failure
 * throws, so the caller is told to retry rather than that its token is bad
 */
const authenticateServiceToken = async (
  request: Request,
): Promise<ReadTokenMinter | null> => {
  const header = request.headers.get("authorization")?.trim() ?? "";
  const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  if (!token || !isPersonalAccessToken(token)) return null;

  const resolved = await resolveUserFromPatOrThrow(token);
  return resolved ? { user: resolved.user, scope: resolved.scope } : null;
};

/** Read a JSON object body, or null when the body is absent or not an object */
const readJsonObject = async (
  request: Request,
): Promise<Record<string, unknown> | null> => {
  try {
    const body: unknown = await request.json();
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

/** Authenticate, read the body, and mint, mapping each refusal to a status */
const handleMint = async (
  { authenticate, mint }: Required<InternalRouteDeps>,
  params: { owner: string; repo: string },
  request: Request,
  set: RouteSet,
) => {
  const caller = await authenticate(request);
  if (!caller) {
    set.status = 401;
    set.headers["WWW-Authenticate"] = BEARER_REALM;
    return { error: "Invalid service credentials", code: "UNAUTHENTICATED" };
  }

  const body = await readJsonObject(request);
  if (!body) {
    set.status = 400;
    return { error: "Expected a JSON object", code: "BAD_USER_INPUT" };
  }

  const result = await mint({
    caller,
    owner: params.owner,
    repo: params.repo,
    organizationId: body.organizationId,
    ttlSeconds: body.ttlSeconds,
  });

  if (result.error) {
    // The precise cause stays here: the response never says whether a
    // repository exists or which workspace it is in
    console.warn(
      JSON.stringify({
        type: "read_token_refused",
        code: result.error.code,
        reason: result.error.reason,
        owner: params.owner,
        repo: params.repo,
        organizationId:
          typeof body.organizationId === "string"
            ? body.organizationId.slice(0, 256)
            : null,
      }),
    );
    set.status = ERROR_STATUS[result.error.code];
    if (result.error.code === "UNAUTHENTICATED")
      set.headers["WWW-Authenticate"] = BEARER_REALM;
    return { error: result.error.message, code: result.error.code };
  }

  return { token: result.token, expiresAt: result.expiresAt };
};

/**
 * Service-to-service routes, authenticated per route by a first-party service
 * user's own token and never by a session.
 *
 * POST /internal/repositories/:owner/:repo/read-tokens
 *   Authorization: Bearer <minting service user's token>
 *   { "organizationId": "<workspace id>", "ttlSeconds": 3600 }
 *
 * Mints a read token for one workspace repository (see
 * `lib/auth/repositoryReadToken`). `:repo` may carry a trailing `.git`.
 * Responds 200 `{ token, expiresAt }` (ISO 8601), or `{ error, code }` with
 * 401 UNAUTHENTICATED, 400 BAD_USER_INPUT, 404 NOT_FOUND (no such repository
 * or not one this workspace may read, deliberately indistinguishable; the
 * cause is logged), or 503 UNAVAILABLE (retry). The credential is checked
 * before the body is read, so an unauthenticated caller learns nothing about
 * the request it sent
 */
export const createInternalRoutes = ({
  authenticate = authenticateServiceToken,
  mint = (args) => mintRepositoryReadToken(args),
}: InternalRouteDeps = {}) =>
  new Elysia({ prefix: "/internal" }).post(
    "/repositories/:owner/:repo/read-tokens",
    async ({ params, request, set }) => {
      // A token response must never be cached anywhere along the way
      set.headers["cache-control"] = "no-store";

      try {
        return await handleMint({ authenticate, mint }, params, request, set);
      } catch (error) {
        // Never a refusal: the caller retries. The detail stays in the log
        console.error("[ReadTokens] Mint failed:", describeError(error));
        set.status = 503;
        return {
          error: "Token minting is temporarily unavailable, try again shortly",
          code: "UNAVAILABLE",
        };
      }
    },
    {
      // Parsed by the handler, after the credential is checked
      parse: "none",
      params: t.Object({ owner: t.String(), repo: t.String() }),
    },
  );

/**
 * The service-to-service listener: `/internal/*` and nothing else, not even
 * health (that stays on the public listener). It runs on `INTERNAL_PORT`,
 * which only a cluster-internal Service reaches, so the minting route is off
 * the public internet. Every route still authenticates its caller: the
 * network boundary is defense in depth, not the credential check
 */
export const createInternalApp = (deps: InternalRouteDeps = {}) =>
  new Elysia({ name: "arbor-internal" })
    .use(errorHandler)
    .use(createInternalRoutes(deps))
    .all("*", ({ set }) => {
      set.status = 404;
      return { error: "Not found", code: "NOT_FOUND" };
    });

/**
 * Mounted first on the public listener: every `/internal` path answers 404
 * there, whatever else the public app routes, so the minting route is never
 * reachable through the public host
 */
export const refuseInternalRoutes = new Elysia({
  name: "refuse-internal-routes",
}).onRequest(({ request, set }) => {
  const { pathname } = new URL(request.url);
  if (pathname === "/internal" || pathname.startsWith("/internal/")) {
    set.status = 404;
    return { error: "Not found", code: "NOT_FOUND" };
  }
});
