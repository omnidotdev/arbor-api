import { useExtendContext } from "@envelop/core";
import { useGenericAuth } from "@envelop/generic-auth";
import { GraphQLError, Kind, getOperationAST } from "graphql";

import { AuthUnavailableError } from "lib/auth/authUnavailable";
import {
  isPersonalAccessToken,
  resolveUserFromPat,
} from "lib/auth/personalAccessToken";
import { resolveUserFromToken } from "lib/auth/resolveUserFromToken";
import { grantableProductFor } from "lib/auth/serviceUsers";
import { scopeAllowsWrite } from "lib/auth/tokenScope";
import { ensureStaffEnrollment } from "lib/beta/staffEnrollment";
import { protectRoutes } from "lib/config/env.config";
import {
  confinementRefusal,
  createConfinementLookup,
  tokenRepositoryFilter,
} from "lib/graphql/plugins/authorization/tokenConfinement";
import { PRODUCT_CONTROL_MUTATIONS } from "lib/productGrant/productControl";
import events from "lib/providers";

import type { Plugin } from "@envelop/core";
import type { ResolveUserFn } from "@envelop/generic-auth";
import type { OrganizationClaim } from "@omnidotdev/providers";
import type {
  DocumentNode,
  GraphQLSchema,
  OperationDefinitionNode,
} from "graphql";
import type { ClaimsSource, ResolvedUser } from "lib/auth/resolveUserFromToken";
import type { TokenScope } from "lib/auth/tokenScope";
import type { SelectUser } from "lib/db/schema";
import type { GraphQLContext } from "lib/graphql/createGraphqlContext";

/**
 * Request-scoped cache for organization claims.
 * Used to pass organizations from resolveUser to context extension.
 */
const requestOrganizationsCache = new WeakMap<Request, OrganizationClaim[]>();

/**
 * Request-scoped cache for where the organization claims came from, so a plan
 * writes the membership mirror only from claims the identity provider vouched
 * for, never from claims the mirror itself served
 */
const requestClaimsSourceCache = new WeakMap<Request, ClaimsSource>();

/**
 * Request-scoped cache for the resolved observer id.
 * Used to pass the caller's identity from resolveUser to the Postgres session.
 */
const requestObserverIdCache = new WeakMap<Request, string>();

/**
 * Request-scoped cache for the presented credential's scope.
 *
 * A personal access token may be narrower than its owning user (read-only, for
 * instance), so the scope must travel to the operation guard rather than being
 * inferred from the user. An IDP session token caches UNRESTRICTED_SCOPE, so the
 * guard only ever acts on a read-only PAT.
 */
const requestScopeCache = new WeakMap<Request, TokenScope>();

/**
 * Whether a resolved scope forbids an operation of the given type.
 *
 * The GraphQL analogue of the git push check: a read-only credential may run
 * queries and subscriptions but not mutations. A write scope (every IDP session
 * token, and a write PAT) permits everything, and an absent scope (no resolved
 * credential) is left to the other authorization layers.
 */
export const operationExceedsScope = (
  scope: TokenScope | undefined,
  operationType: string | undefined,
): boolean => {
  if (!scope || scopeAllowsWrite(scope)) return false;
  return operationType === "mutation";
};

/**
 * Whether a read-only credential may still run this mutation: a first-party
 * product, presenting its own unconfined token, managing its repository grants
 * (every root field one of `PRODUCT_CONTROL_MUTATIONS`). A product's token is
 * read-only so it writes no repository content itself, yet it must ask for a
 * grant and mint the per-job tokens that do. Each of those mutations runs its
 * own authorization; this only lets the request reach it
 */
export const isProductControlOperation = (
  operation: OperationDefinitionNode | null | undefined,
  observer: { identityProviderId: string } | null | undefined,
  scope: TokenScope | undefined,
): boolean => {
  if (operation?.operation !== "mutation") return false;
  if (!scope || scope.repositories !== null || scope.boundOrganizationId)
    return false;
  if (!grantableProductFor(observer ?? null)) return false;

  const selections = operation.selectionSet.selections;
  return (
    selections.length > 0 &&
    selections.every(
      (selection) =>
        selection.kind === Kind.FIELD &&
        PRODUCT_CONTROL_MUTATIONS.has(selection.name.value),
    )
  );
};

/**
 * Session variable carrying the caller's identity into Postgres.
 *
 * Row-level security policies read this to decide what the GraphQL connection
 * may see. Kept in one place so a policy and the value it reads cannot drift.
 */
export const OBSERVER_SETTING = "app.user_id";

/**
 * Build the Postgres settings for a request.
 *
 * Empty string for an anonymous caller rather than an omitted key, so the value
 * is always explicit. A policy must therefore read it as
 * `nullif(current_setting('app.user_id', true), '')::uuid`, which is null when
 * anonymous and fails closed. Casting the empty string directly would raise
 * instead of denying.
 *
 * The adaptor applies these with `set_config(..., true)`, so they are
 * transaction-local and cannot leak into the next checkout of the same pooled
 * connection.
 */
export const buildPgSettings = (
  observerId: string | undefined,
): Record<string, string> => ({ [OBSERVER_SETTING]: observerId ?? "" });

/**
 * Validate user session and resolve user if successful.
 *
 * Delegates token validation and user upsert to the shared
 * `resolveUserFromToken` core so the GraphQL pipeline and the Smart-HTTP
 * git access layer share identical semantics.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth#getting-started
 */
const resolveUser: ResolveUserFn<SelectUser, GraphQLContext> = async (ctx) => {
  const accessToken = ctx.request.headers
    .get("authorization")
    ?.split("Bearer ")[1]
    ?.trim();

  // Check for missing or empty token
  if (!accessToken) {
    if (!protectRoutes) return null;
    return null;
  }

  // A personal access token authenticates as its owning user; anything else is
  // treated as an IDP session access token (JWT via the userinfo endpoint).
  // Mirrors the Smart-HTTP git access layer (lib/git/gitAccess) so the two auth
  // paths cannot drift.
  let resolved: ResolvedUser | null;
  try {
    resolved = isPersonalAccessToken(accessToken)
      ? await resolveUserFromPat(accessToken, ctx.db)
      : await resolveUserFromToken(accessToken, ctx.db);
  } catch (err) {
    if (!(err instanceof AuthUnavailableError)) throw err;
    // An outage answers "try again", never as a caller who is signed out
    throw new GraphQLError(err.message, {
      extensions: { code: "UNAVAILABLE", http: { status: 503 } },
    });
  }

  if (!resolved) return null;

  // Store organizations in request-scoped cache for context extension, with
  // where they came from
  requestOrganizationsCache.set(ctx.request, resolved.organizations);
  requestClaimsSourceCache.set(ctx.request, resolved.claimsSource);
  // and the identity the Postgres session runs under
  requestObserverIdCache.set(ctx.request, resolved.user.id);
  // and the credential's scope, so the operation guard can refuse a mutation
  // from a read-only token
  requestScopeCache.set(ctx.request, resolved.scope);

  // Auto-approve Omni staff into the closed beta on first sight, so they reach
  // the app without hand-filling the apply form. Best-effort and self-guarding
  // (never throws), a cheap existence check per request and a single write when
  // absent, so it can never fail authentication
  await ensureStaffEnrollment({
    observer: resolved.user,
    db: ctx.db,
    emit: (event) => events.emit(event),
  });

  return resolved.user;
};

/**
 * Context extension plugin to add organizations from IDP claims, and where
 * they came from (null when no credential was resolved).
 * Must be used after useGenericAuth to have access to the request.
 */
const organizationsContextPlugin = useExtendContext(
  ({ request }: { request: Request }) => ({
    organizations: requestOrganizationsCache.get(request) ?? [],
    claimsSource: requestClaimsSourceCache.get(request) ?? null,
  }),
);

/**
 * Context extension plugin carrying the caller's identity into Postgres.
 *
 * Grafast passes `context.pgSettings` to `withPgClient` on every checkout, so
 * this is what puts the observer id on the GraphQL connection's session. It runs
 * after useGenericAuth, which is why the id comes from the request-scoped cache
 * rather than the context.
 *
 * Note this makes every GraphQL query run inside a transaction: the adaptor only
 * opens one when there are settings to apply.
 */
const pgSettingsContextPlugin = useExtendContext(
  ({ request }: { request: Request }) => ({
    pgSettings: buildPgSettings(requestObserverIdCache.get(request)),
  }),
);

/**
 * Context extension plugin carrying the credential's scope to plans.
 *
 * `tokenScope` lets a plan refuse what a confined token may not do (minting a
 * token), and `tokenRepositoryIds` is what the read filters in
 * `RepositoryRead.plugin.ts` narrow connections by. Both are null when no
 * credential was resolved or it is not confined.
 */
const tokenScopeContextPlugin = useExtendContext(
  ({ request }: { request: Request }) => {
    const scope = requestScopeCache.get(request) ?? null;
    return {
      tokenScope: scope,
      tokenRepositoryIds: tokenRepositoryFilter(scope),
    };
  },
);

/**
 * Operation guard enforcing a credential's write scope.
 *
 * Runs after useGenericAuth, so the scope resolved for the request is in the
 * cache. A read-only personal access token may read but not mutate; a session
 * token and a write PAT carry UNRESTRICTED_SCOPE and pass. An operation that
 * cannot be resolved from the document is left to the executor.
 */
const tokenScopeGuardPlugin: Plugin<GraphQLContext> = {
  onExecute({ args }) {
    const scope = requestScopeCache.get(args.contextValue.request);
    if (!scope || scopeAllowsWrite(scope)) return;

    const operation = getOperationAST(
      args.document,
      args.operationName ?? undefined,
    );
    if (
      operationExceedsScope(scope, operation?.operation) &&
      !isProductControlOperation(operation, args.contextValue.observer, scope)
    )
      throw new GraphQLError("This token is read-only", {
        extensions: { code: "FORBIDDEN" },
      });
  },
};

/**
 * Refuse an operation that reaches outside a confined token's repositories.
 *
 * Throws the same FORBIDDEN error the read-only guard does. Only a token
 * confined to repositories is checked, so an IDP session and an unconfined
 * token never pay for the walk or the lookups
 */
const enforceConfinement = async (args: {
  contextValue: GraphQLContext;
  schema: GraphQLSchema;
  document: DocumentNode;
  operationName?: string | null;
  variableValues?: Record<string, unknown> | null;
}) => {
  const scope = requestScopeCache.get(args.contextValue.request);
  if (!scope || scope.repositories === null) return;

  const refusal = await confinementRefusal({
    scope,
    schema: args.schema,
    document: args.document,
    operationName: args.operationName,
    variableValues: args.variableValues,
    lookup: createConfinementLookup(args.contextValue.db),
  });

  if (refusal)
    throw new GraphQLError(refusal, { extensions: { code: "FORBIDDEN" } });
};

/**
 * Operation guard enforcing a credential's repository confinement, the GraphQL
 * counterpart of the git transport's and the MCP gates' checks. Runs for
 * queries, mutations, and subscriptions alike
 */
const confinedTokenGuardPlugin: Plugin<GraphQLContext> = {
  async onExecute({ args }) {
    await enforceConfinement(args);
  },
  async onSubscribe({ args }) {
    await enforceConfinement(args);
  },
};

/**
 * Authentication plugin.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth
 */
const authenticationPlugin = [
  useGenericAuth({
    contextFieldName: "observer",
    resolveUserFn: resolveUser,
    mode: protectRoutes ? "protect-all" : "resolve-only",
  }),
  organizationsContextPlugin,
  pgSettingsContextPlugin,
  tokenScopeContextPlugin,
  tokenScopeGuardPlugin,
  confinedTokenGuardPlugin,
];

export default authenticationPlugin;
