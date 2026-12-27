import { createWithPgClient } from "postgraphile/adaptors/pg";

import { dbPool, graphqlPgPool } from "lib/db/db";
import { pgSubscriber } from "lib/db/pubsub";

import type { YogaInitialContext } from "graphql-yoga";
import type { ClaimsSource } from "lib/auth/resolveUserFromToken";
import type { TokenScope } from "lib/auth/tokenScope";
import type { SelectUser } from "lib/db/schema";
import type { WithPgClient } from "postgraphile/@dataplan/pg";
import type {
  NodePostgresPgClient,
  PgSubscriber,
} from "postgraphile/adaptors/pg";

// Postgraphile executes every GraphQL query through this, so it is the one place
// that must use the GraphQL pool. `db` below stays on the internal pool: it backs
// the custom Grafast plans and the authentication path, which cannot be
// constrained (see lib/db/db.ts)
const withPgClient = createWithPgClient({ pool: graphqlPgPool });

/** Organization claim structure from IDP JWT claims */
export interface OrganizationClaim {
  id: string;
  slug: string;
  type: "personal" | "team";
  roles: string[];
  teams: Array<{ id: string; name: string }>;
}

// Merge declarations for `observer` and `db` which are used within plan resolvers. See: https://grafast.org/grafast/step-library/standard-steps/context#typescript
declare global {
  namespace Grafast {
    interface Context {
      observer: SelectUser | null;
      db: typeof dbPool;
      /** Organization claims from IDP JWT, resolved by authentication plugin */
      organizations: OrganizationClaim[];
      /**
       * Where `organizations` came from, null when no credential was
       * resolved. Only identity claims may be written to the membership mirror
       */
      claimsSource: ClaimsSource | null;
      /** Request-scoped authz permission cache to avoid duplicate PDP calls */
      authzCache: Map<string, boolean>;
      /** Postgres subscription client, read by the grafast `listen` step */
      pgSubscriber: PgSubscriber | null;
      /** Network request, for headers a plan reads (never logged) */
      request: Request;
      /** Scope of the presented credential, null when none was resolved */
      tokenScope: TokenScope | null;
      /**
       * The credential's repositories as a Postgres array literal for the read
       * filters, null when it is not confined to repositories
       */
      tokenRepositoryIds: string | null;
    }
  }
}

export interface GraphQLContext {
  /** API observer, injected by the authentication plugin and controlled via `contextFieldName`. Related to the viewer pattern: https://wundergraph.com/blog/graphql_federation_viewer_pattern */
  observer: SelectUser | null;
  /** Network request. */
  request: Request;
  /** Database. */
  db: typeof dbPool;
  /** Postgres client, injected by Postgraphile. */
  withPgClient: WithPgClient<NodePostgresPgClient>;
  /** Postgres settings for the current request, injected by Postgraphile. */
  pgSettings: Record<string, string | undefined> | null;
  /** Postgres subscription client for the current request, injected by Postgraphile. */
  pgSubscriber: PgSubscriber | null;
  /** Organization claims from IDP JWT, resolved by authentication plugin */
  organizations: OrganizationClaim[];
  /** Where `organizations` came from, null when no credential was resolved */
  claimsSource: ClaimsSource | null;
  /** Request-scoped authz permission cache to avoid duplicate PDP calls */
  authzCache: Map<string, boolean>;
}

/**
 * Create a GraphQL context.
 * @see https://graphql.org/learn/execution/#root-fields-and-resolvers
 */
const createGraphqlContext = async ({
  request,
}: Omit<YogaInitialContext, "waitUntil">): Promise<
  Omit<
    GraphQLContext,
    "observer" | "organizations" | "claimsSource" | "pgSettings"
  >
> => ({
  request,
  db: dbPool,
  withPgClient,
  authzCache: new Map(),
  // injected here (not by Postgraphile) because this app supplies its own
  // context function; the grafast `listen` step reads it for subscriptions
  pgSubscriber,
});

export default createGraphqlContext;
