/**
 * @file One-shot: make every Keystone site repository private.
 *
 * ============================ OPERATOR SCRIPT ============================
 * Keystone used to create a site's workspace repository public. A site's
 * source can carry secrets a public repository would expose, so site
 * repositories are now private, and Fractal builds clone them with a
 * short-lived read token minted per build (`POST /internal/repositories/...
 * /read-tokens`). This flips the repositories created before that to private.
 *
 * A Keystone site repository is a workspace repository (one with an
 * `organizationId`) whose slug starts with `site-` and on which the `keystone`
 * service user is a collaborator (the grant `createWorkspaceRepository` gives
 * it). Nothing else is touched: a personal repository never qualifies, since
 * Keystone never creates one and a person may have granted the service user
 * access to a repository of their own.
 *
 * Dry run by default: it prints what it would change and writes nothing. Pass
 * `--apply` to write. It prints counts only, never repository contents or any
 * credential. Re-running is safe: an already-private repository is skipped.
 *
 * The workspace plan's private-repository limit is deliberately NOT applied:
 * this is a security migration of repositories that should never have been
 * public, so a workspace may end up over its limit (it can still read, push
 * and publish; only making another repository private is refused).
 *
 *   DATABASE_URL=<arbor db url> bun run src/scripts/backfillKeystoneSiteVisibility.ts
 *   DATABASE_URL=<arbor db url> bun run src/scripts/backfillKeystoneSiteVisibility.ts --apply
 *
 * Make sure Fractal builds clone with minted read tokens before applying.
 * Until then they clone with the shared `fractal-builds` token, which reads
 * public repositories only, so a build fails once its repository is private.
 * ========================================================================
 */

import { and, eq, inArray, isNotNull, like } from "drizzle-orm";

import { FIRST_PARTY_SERVICE_USERS } from "lib/auth/serviceUsers";
import { dbPool, pgPool } from "lib/db/db";
import {
  repositoryCollaboratorTable,
  repositoryTable,
  userTable,
} from "lib/db/schema";
import { indexRepository, isSearchEnabled } from "lib/search";

/** The service user whose collaborator grant marks a Keystone repository */
const KEYSTONE_USERNAME = "keystone";

/** Slug prefix Keystone gives every site repository */
const SITE_SLUG_PREFIX = "site-";

const run = async () => {
  const apply = process.argv.slice(2).includes("--apply");

  const def = FIRST_PARTY_SERVICE_USERS.find(
    (d) => d.username === KEYSTONE_USERNAME,
  );
  if (!def) throw new Error(`No "${KEYSTONE_USERNAME}" service user defined`);

  const [keystone] = await dbPool
    .select({ id: userTable.id })
    .from(userTable)
    .where(eq(userTable.identityProviderId, def.identityProviderId));

  if (!keystone) {
    console.info(
      `[BackfillSiteVisibility] The ${KEYSTONE_USERNAME} service user is not seeded here; nothing to do`,
    );
    await pgPool.end();
    return;
  }

  const sites = await dbPool
    .select({
      id: repositoryTable.id,
      visibility: repositoryTable.visibility,
      organizationId: repositoryTable.organizationId,
    })
    .from(repositoryTable)
    .innerJoin(
      repositoryCollaboratorTable,
      and(
        eq(repositoryCollaboratorTable.repositoryId, repositoryTable.id),
        eq(repositoryCollaboratorTable.userId, keystone.id),
      ),
    )
    .where(
      and(
        isNotNull(repositoryTable.organizationId),
        like(repositoryTable.slug, `${SITE_SLUG_PREFIX}%`),
      ),
    );

  const toChange = sites.filter((site) => site.visibility !== "private");
  const workspaces = new Set(toChange.map((site) => site.organizationId));

  console.info(
    [
      `[BackfillSiteVisibility] ${apply ? "APPLY" : "DRY RUN (pass --apply to write)"}`,
      `  site repositories found : ${sites.length}`,
      `  already private         : ${sites.length - toChange.length}`,
      `  to make private         : ${toChange.length}`,
      `  workspaces affected     : ${workspaces.size}`,
    ].join("\n"),
  );

  if (!apply || toChange.length === 0) {
    await pgPool.end();
    return;
  }

  const updated = await dbPool
    .update(repositoryTable)
    .set({ visibility: "private", updatedAt: new Date().toISOString() })
    .where(
      and(
        inArray(
          repositoryTable.id,
          toChange.map((site) => site.id),
        ),
        isNotNull(repositoryTable.organizationId),
      ),
    )
    .returning();

  // Search entries carry visibility. Best-effort: a failure is logged by the
  // indexer and the next update of the repository catches it up
  if (isSearchEnabled) {
    for (const repository of updated) {
      if (repository.organizationId)
        await indexRepository(repository, repository.organizationId);
    }
  }

  console.info(
    `[BackfillSiteVisibility] made ${updated.length} site repositories private`,
  );

  await pgPool.end();
};

run().catch(async (err) => {
  console.error("[BackfillSiteVisibility] failed:", err);
  await pgPool.end().catch(() => undefined);
  process.exit(1);
});
