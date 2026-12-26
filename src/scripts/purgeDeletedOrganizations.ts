/**
 * @file One-shot: delete the workspaces that were only soft-deleted.
 *
 * ============================ OPERATOR SCRIPT ============================
 * `organization.deleted` used to set `organization.deleted_at` and keep
 * everything else: repositories, their pull requests, git storage and the
 * rest. The identity provider sends that event only once a workspace is gone
 * for good, so it now deletes the workspace outright (see
 * `lib/idp/deletion`). This deletes the workspaces soft-deleted before that,
 * the same way: rows through cascading foreign keys, then git storage and
 * search documents, with any storage left over retried by the server's sweep.
 *
 * Dry run by default: it prints how many workspaces and repositories it would
 * delete and writes nothing. Pass `--apply` to delete. It prints counts and
 * opaque ids only. Re-running is safe: a workspace already gone is skipped.
 * Take a database backup first: this cannot be undone.
 *
 *   DATABASE_URL=<arbor db url> bun run src/scripts/purgeDeletedOrganizations.ts
 *   DATABASE_URL=<arbor db url> bun run src/scripts/purgeDeletedOrganizations.ts --apply
 *
 * Run it where the API runs (same `GIT_REPOS_PATH`, or `USE_ARBOR_GIT` and
 * `GIT_SERVICE_URL`), so the git storage it removes is the real one.
 * ========================================================================
 */

import { count, inArray, isNotNull } from "drizzle-orm";

import { dbPool, pgPool } from "lib/db/db";
import { organizationTable, repositoryTable } from "lib/db/schema";
import {
  deleteWorkspaceForOrganization,
  describeError,
} from "lib/idp/deletion";

const run = async () => {
  const apply = process.argv.slice(2).includes("--apply");

  const organizations = await dbPool
    .select({
      id: organizationTable.id,
      idpOrganizationId: organizationTable.idpOrganizationId,
    })
    .from(organizationTable)
    .where(isNotNull(organizationTable.deletedAt));

  const [repositories] = organizations.length
    ? await dbPool
        .select({ value: count() })
        .from(repositoryTable)
        .where(
          inArray(
            repositoryTable.organizationId,
            organizations.map(({ id }) => id),
          ),
        )
    : [{ value: 0 }];

  console.info(
    `[PurgeDeletedOrganizations] ${organizations.length} soft-deleted workspaces, ${repositories?.value ?? 0} repositories${apply ? "" : " (dry run, pass --apply to delete)"}`,
  );

  if (!apply) {
    await pgPool.end();
    return;
  }

  let storagePending = 0;
  for (const { idpOrganizationId } of organizations) {
    const result = await deleteWorkspaceForOrganization(
      dbPool,
      idpOrganizationId,
    );
    storagePending += result.storagePending;
    console.info(
      `[PurgeDeletedOrganizations] ${idpOrganizationId}: ${result.repositoriesDeleted} repositories deleted, ${result.storagePending} storage removals left to the sweep`,
    );
  }

  console.info(
    `[PurgeDeletedOrganizations] deleted ${organizations.length} workspaces, ${storagePending} storage removals left to the sweep`,
  );

  await pgPool.end();
};

run().catch(async (err) => {
  console.error("[PurgeDeletedOrganizations] failed:", describeError(err));
  await pgPool.end().catch(() => undefined);
  process.exit(1);
});
