import { readFileSync } from "node:fs";

import { cors } from "@elysiajs/cors";
import { yoga } from "@elysiajs/graphql-yoga";
import { useOpenTelemetry } from "@envelop/opentelemetry";
import { useParserCache } from "@envelop/parser-cache";
import { useValidationCache } from "@envelop/validation-cache";
import { useDisableIntrospection } from "@graphql-yoga/plugin-disable-introspection";
import {
  applicationSubmittedSchemaRegistrations,
  registerSchemas,
} from "@omnidotdev/providers/events";
import { trace } from "@opentelemetry/api";
import { Elysia } from "elysia";
import { useGrafast } from "grafast/envelop";
import { makeSchema } from "postgraphile";
import webhooks from "webhooks";

import { startStaleMembershipSweep } from "lib/auth/organizationMembership";
import {
  startRepositoryReadTokenSweep,
  sweepExpiredRepositoryReadTokens,
} from "lib/auth/repositoryReadToken";
import { betaStaffGate } from "lib/beta/staffEnrollment";
import appConfig from "lib/config/app.config";
import {
  ALLOW_RLS_BYPASS,
  CORS_ALLOWED_ORIGINS,
  INTERNAL_PORT,
  PORT,
  VORTEX_API_KEY,
  VORTEX_API_URL,
  accountExportServiceKey,
  gitBaseUrl,
  isDevEnv,
  isProdEnv,
} from "lib/config/env.config";
import graphilePreset from "lib/config/graphile.config";
import { dbPool, graphqlPgPool } from "lib/db/db";
import { pgSubscriber } from "lib/db/pubsub";
import { warnIfRowLevelSecurityIsBypassed } from "lib/db/rowLevelSecurity";
import { configureBillingEntityResolver } from "lib/entitlements";
import errorHandler from "lib/errors/errorHandler";
import {
  ensureReposDirectory,
  gitService,
  initArborGitBackend,
  isArborGitEnabled,
} from "lib/git";
import createGraphqlContext from "lib/graphql/createGraphqlContext";
import {
  armorPlugin,
  authenticationPlugin,
  betaGatePlugin,
  polyrepoGraphGatePlugin,
} from "lib/graphql/plugins";
import { sweepDeletedAccounts, sweepPurgedWorkspaces } from "lib/idp/deletion";
import describeError from "lib/logging/describeError";
import safeYogaLogger from "lib/logging/safeYogaLogger";
import { rateLimit } from "lib/middleware/rateLimit";
import { sweepExpiredProductTokens } from "lib/productGrant";
import ensureVortexSubscriptions from "lib/providers/subscriptions";
import { sweepStoragePurges } from "lib/repository/storagePurge";
import { initializeSearchIndexes, search } from "lib/search";
import { startSweep } from "lib/sweep";
import { createAccountExportRoutes } from "routes/accountExport.routes";
import applyRoutes from "routes/apply.routes";
import gitRoutes from "routes/git.routes";
import {
  createInternalApp,
  refuseInternalRoutes,
} from "routes/internal.routes";

const commit = (() => {
  try {
    return readFileSync("/app/.git-sha", "utf-8").trim();
  } catch {
    return "unknown";
  }
})();

// Build the beta staff gate now, so a missing staff list config fails boot
// instead of denying every staff check at request time. Keep this call: the
// gate is otherwise built lazily on the first request
betaStaffGate();

// Register event schemas with Vortex
if (VORTEX_API_URL && VORTEX_API_KEY) {
  registerSchemas(VORTEX_API_URL, VORTEX_API_KEY, [
    {
      name: "arbor.repository.created",
      source: "omni.arbor",
      description: "Repository created",
    },
    {
      name: "arbor.repository.transferred",
      source: "omni.arbor",
      description: "Repository moved to another organization",
    },
    {
      name: "arbor.ref.created",
      source: "omni.arbor",
      description: "Branch or tag created",
    },
    {
      name: "arbor.ref.deleted",
      source: "omni.arbor",
      description: "Branch or tag deleted",
    },
    {
      name: "arbor.pull_request.merged",
      source: "omni.arbor",
      description: "Pull request merged",
    },
    {
      name: "arbor.pull_request.closed",
      source: "omni.arbor",
      description: "Pull request closed without merging",
    },
    {
      name: "arbor.pull_request.reopened",
      source: "omni.arbor",
      description: "Closed pull request reopened",
    },
    {
      name: "arbor.repository.pushed",
      source: "omni.arbor",
      description:
        "A push landed; consumers trigger deploys or close feedback/task loops",
    },
    {
      name: "arbor.change.merged",
      source: "omni.arbor",
      description:
        "A change landed, carrying linked issue/task references for Backfeed/Runa",
    },
    {
      name: "arbor.verification_check.reported",
      source: "omni.arbor",
      description:
        "A verification check was created or updated on a change (ids and outcome only)",
    },
    {
      name: "arbor.product_grant.created",
      source: "omni.arbor",
      description: "A repository was granted to a first-party product",
    },
    {
      name: "arbor.product_grant.revoked",
      source: "omni.arbor",
      description: "A first-party product's repository grant was revoked",
    },
    // shared cross-product contract: registers the validated payload schema
    // (required identity, non-empty handle) Bifrost ingests, not a bare name,
    // plus version 2 carrying the applicant's Gatekeeper id
    ...applicationSubmittedSchemaRegistrations("arbor", "omni.arbor"),
  ]).catch((err) => {
    console.warn("[Events] Schema registration failed:", describeError(err));
  });
}

// Ensure the Vortex webhook subscription exists (idempotent, guarded by env).
// Not awaited: subscription registration must not sit on the boot path
void ensureVortexSubscriptions();

// Report whether the GraphQL connection can be constrained by row-level
// security. Deliberately the GraphQL pool and not the internal one: the internal
// pool is meant to bypass RLS (authentication has to read the user row that
// establishes who the caller is), so checking it would report the wrong
// connection. Not awaited: a diagnostic must not sit on the boot path
warnIfRowLevelSecurityIsBypassed((sql) => graphqlPgPool.query(sql), {
  // enforced in production only: locally the connection is the superuser that
  // owns the schema, and crashing on that would make the service undevelopable
  enforce: isProdEnv && ALLOW_RLS_BYPASS !== "true",
}).catch((err) => {
  console.error(`[Startup] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});

// Build the schema at runtime from database introspection. arbor-api has custom Grafast
// plans that close over runtime singletons (gitService, repositoryService), so it uses
// makeSchema at boot rather than a pre-compiled executable schema
const { schema } = await makeSchema(graphilePreset);

// Optional MCP (Model Context Protocol) server, mounted at /mcp so AI agents can
// drive the forge natively. Loaded defensively: any failure to initialize the
// MCP module degrades to a no-op plugin and logs a warning, so a broken MCP
// integration can never prevent the server from booting
const { mcpRoutes, mcpEnabled } = await (async () => {
  try {
    const { default: routes } = await import("routes/mcp.routes");
    return { mcpRoutes: routes, mcpEnabled: true };
  } catch (err) {
    console.warn(
      "[MCP] Initialization failed, MCP server disabled:",
      describeError(err),
    );
    return { mcpRoutes: new Elysia(), mcpEnabled: false };
  }
})();

// Billing is keyed on the identity provider's organization id, while Arbor
// code holds its own organization row id, so plan lookups translate first
configureBillingEntityResolver(async (organizationId) => {
  const organization = await dbPool.query.organizationTable.findFirst({
    where: (table, { eq }) => eq(table.id, organizationId),
    columns: { idpOrganizationId: true },
  });
  return organization?.idpOrganizationId ?? null;
});

/**
 * Elysia server.
 */
const app = new Elysia({
  ...(isDevEnv && {
    serve: {
      // https://elysiajs.com/patterns/configuration#serve-tls
      // https://bun.sh/guides/http/tls
      // NB: Elysia (and Bun) trust the well-known CA list curated by Mozilla (https://wiki.mozilla.org/CA/Included_Certificates), but they can be customized here if needed (`tls.ca` option)
      tls: {
        certFile: "cert.pem",
        keyFile: "key.pem",
      },
    },
  }),
})
  .use(errorHandler)
  // Service-to-service routes live on the internal listener only
  .use(refuseInternalRoutes)
  .get("/health", () => ({ status: "ok", commit }))
  .use(
    cors({
      origin: CORS_ALLOWED_ORIGINS!.split(","),
      methods: ["GET", "POST", "DELETE", "OPTIONS"],
    }),
  )
  .onAfterHandle(({ set }) => {
    set.headers["X-Content-Type-Options"] = "nosniff";
    set.headers["X-Frame-Options"] = "DENY";
    set.headers["X-XSS-Protection"] = "1; mode=block";
    set.headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
  })
  // Rate limiting: 100 requests per minute for general API
  // Skip webhooks (they're server-to-server with signatures)
  .use(
    rateLimit({
      max: isProdEnv ? 100 : 1000, // Higher limit in dev
      windowMs: 60_000,
      skip: (request) => {
        const url = new URL(request.url);
        // Skip rate limiting for webhooks (authenticated via signatures)
        return url.pathname.startsWith("/webhooks");
      },
    }),
  )
  .use(webhooks)
  // "Download your data": Gatekeeper's service key only, never a user token
  .use(
    createAccountExportRoutes({
      serviceKey: accountExportServiceKey,
      db: dbPool,
      gitBaseUrl,
      listRefs: async ({ owner, name }) => {
        const [branches, tags] = await Promise.all([
          gitService.listBranches(owner, name),
          gitService.listTags(owner, name),
        ]);
        return { branches, tags };
      },
    }),
  )
  // public applicant counter (unauthenticated, outside the GraphQL beta gate)
  .use(applyRoutes)
  .use(gitRoutes)
  .use(mcpRoutes)
  .use(
    yoga({
      schema,
      context: createGraphqlContext,
      graphiql: isDevEnv,
      // Logs an error by what it is and where it came from
      logging: safeYogaLogger,
      plugins: [
        ...armorPlugin,
        ...authenticationPlugin,
        // enforce the closed-beta whitelist AFTER authentication, so the
        // observer, org claims, and db are resolved on the context
        betaGatePlugin,
        // enforce the polyrepo graph tier on the reads it is built from (edges
        // across a repository list), not only on the client's opt-in field
        polyrepoGraphGatePlugin,
        // disable GraphQL schema introspection in production to mitigate reverse engineering
        isProdEnv && useDisableIntrospection(),
        isProdEnv &&
          // Record operation names and timing only: variables, results, the
          // document, and resolver args carry secrets and personal data. The global
          // provider is passed so spans never fall back to the plugin's console
          // exporter, which prints them into the logs
          useOpenTelemetry(
            {
              variables: false,
              result: false,
              document: false,
              resolvers: false,
            },
            trace.getTracerProvider(),
          ),
        // parser and validation caches recommended for Grafast (https://grafast.org/grafast/servers#envelop)
        useParserCache(),
        useValidationCache(),
        useGrafast(),
      ],
    }),
  )
  .listen(PORT);

// Service-to-service listener (build read tokens, for a flagged service
// user's token only), reached in-cluster only. Plain HTTP: it never leaves
// the cluster network
const internalApp = createInternalApp().listen(INTERNAL_PORT);

// Ensure the local git repositories directory exists, only for in-process git:
// with arbor-git configured the repositories live on its volume instead
if (!isArborGitEnabled()) {
  ensureReposDirectory().catch((err) => {
    console.error(
      "[Git] Failed to create repositories directory:",
      describeError(err),
    );
  });
}

// Connect to the arbor-git backend when enabled and log its reachability. It
// never changes routing (an unreachable backend fails git requests, it does not
// fall back to in-process git). Not awaited: the boot path must not block on it
initArborGitBackend().catch((err) => {
  console.error("[Git] arbor-git backend init failed:", describeError(err));
});

// Delete expired build read tokens, expired product job tokens, and
// unconfirmed workspace memberships now and every so often. Not awaited, and a
// failed pass only logs
startRepositoryReadTokenSweep(
  async () =>
    (await sweepExpiredRepositoryReadTokens()) +
    (await sweepExpiredProductTokens(dbPool)),
);
startStaleMembershipSweep();

// Finish removing git storage of repositories that are gone
startSweep("Storage", async () => {
  const removed = await sweepStoragePurges(dbPool);
  return removed ? `Removed storage of ${removed} deleted repositories` : null;
});

// Finish what workspace and account deletions left behind. Each a sweep of its
// own, so one that fails holds up none of the others
startSweep("IDP Deletion", async () => {
  const deleted = await sweepPurgedWorkspaces(dbPool);
  return deleted ? `Deleted ${deleted} purged workspaces` : null;
});
startSweep("IDP Deletion", async () => {
  const swept = await sweepDeletedAccounts(dbPool);
  return Object.values(swept).some(Boolean)
    ? `Finished deleted accounts: ${JSON.stringify(swept)}`
    : null;
});

// Initialize search indexes if search is enabled
if (search) {
  initializeSearchIndexes().catch((err) => {
    console.error("[Search] Failed to initialize indexes:", describeError(err));
  });
}

console.info(
  `🦊 ${appConfig.name} Elysia server running at ${app.server?.url.toString().slice(0, -1)}`,
);

console.info(
  `🧘 ${appConfig.name} GraphQL Yoga API running at ${app.server?.url}graphql`,
);

console.info(`🌳 ${appConfig.name} Git API running at ${app.server?.url}git`);

console.info(
  `🔒 ${appConfig.name} internal API (in-cluster only) running at ${internalApp.server?.url}internal`,
);

if (mcpEnabled) {
  console.info(
    `🤖 ${appConfig.name} MCP server mounted at ${app.server?.url}mcp`,
  );
}

// Release the LISTEN/NOTIFY subscriber's held connection on shutdown so it does
// not linger after the process is asked to stop
const shutdown = (signal: string) => {
  console.info(`[Server] Received ${signal}, shutting down...`);
  pgSubscriber.release();
  app.stop();
  internalApp.stop();
  process.exit(0);
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
