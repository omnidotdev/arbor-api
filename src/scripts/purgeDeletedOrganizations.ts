/**
 * @file One-shot: purge the workspaces `organization.deleted` only soft-deleted.
 *
 * ============================ OPERATOR SCRIPT ============================
 * `organization.deleted` used to set `organization.deleted_at` and keep
 * everything else: repositories, their pull requests, git storage and the
 * rest. The identity provider delivers that event once the organization is
 * gone from it, so it now deletes the workspace outright (see
 * `lib/idp/deletion`). This purges the workspaces soft-deleted before that,
 * the same way.
 *
 * Fails closed (see `lib/idp/backfillDeletedWorkspaces`): a workspace is
 * purged only when it was marked by that event (`deletion_reason`) and the
 * identity provider answers 404 for it. A workspace with a repository still
 * stored at its `{username}/{slug}` path waits for `migrateStorageToIds.ts`.
 * Anything else is listed and left.
 *
 * Dry run by default: it lists each soft-deleted workspace (identity provider
 * id, repository count, purge or skip and why) and writes nothing. `--apply`
 * purges, and requires `--backup <path>` naming a non-empty database dump
 * taken first: this cannot be undone. Re-running is safe.
 *
 * Run it only inside the arbor-api pod, which has the real configuration (it
 * refuses to run anywhere else, and refuses any identity provider but the
 * production Gatekeeper). Before planning it asks about one live workspace
 * and stops unless that comes back as existing. `--apply` deletes the rows
 * and records each repository's git storage and search entry for the API's
 * own sweep, which runs every 10 minutes. Copy the dump into the pod first:
 *
 *   kubectl -n fractal-arbor exec -i deploy/arbor-api -- \
 *     bun run src/scripts/purgeDeletedOrganizations.ts
 *   kubectl -n fractal-arbor exec -i deploy/arbor-api -- \
 *     bun run src/scripts/purgeDeletedOrganizations.ts --apply --backup <path in pod>
 * ========================================================================
 */

import { stat } from "node:fs/promises";

import { AUTH_BASE_URL } from "lib/config/env.config";
import { dbPool, pgPool } from "lib/db/db";
import {
  applyBackfill,
  checkOrganizationInIdp,
  identityProviderRefusal,
  planBackfill,
  probeIdentityProvider,
} from "lib/idp/backfillDeletedWorkspaces";
import { describeError } from "lib/idp/deletion";

const TAG = "[PurgeDeletedOrganizations]";

/** The `--backup` path, when it names a non-empty file */
const backupPath = async (args: string[]): Promise<string | null> => {
  const index = args.indexOf("--backup");
  const path = index >= 0 ? args[index + 1] : undefined;
  if (!path || path.startsWith("--")) return null;
  try {
    const file = await stat(path);
    return file.isFile() && file.size > 0 ? path : null;
  } catch {
    return null;
  }
};

const run = async () => {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");

  if (apply && !(await backupPath(args))) {
    console.error(
      `${TAG} --apply needs --backup <path> naming a non-empty database dump taken first`,
    );
    process.exitCode = 1;
    return;
  }
  // Only where the API runs, with its real configuration: a local run reads
  // a development env file, whose identity provider says nothing about
  // production workspaces
  if (!process.env.KUBERNETES_SERVICE_HOST) {
    console.error(
      `${TAG} run this inside the arbor-api pod, not locally (see the header of this file)`,
    );
    process.exitCode = 1;
    return;
  }

  console.info(`${TAG} identity provider: ${AUTH_BASE_URL ?? "(unset)"}`);
  const refusal = identityProviderRefusal(AUTH_BASE_URL);
  if (refusal) {
    console.error(`${TAG} ${refusal}, so no workspace can be confirmed gone`);
    process.exitCode = 1;
    return;
  }

  const check = (id: string) =>
    checkOrganizationInIdp(id, { baseUrl: AUTH_BASE_URL });
  if (!(await probeIdentityProvider(dbPool, check))) {
    console.error(
      `${TAG} the identity provider did not confirm a live workspace exists, so none of its answers are trusted`,
    );
    process.exitCode = 1;
    return;
  }

  const plan = await planBackfill(dbPool, check);

  for (const { idpOrganizationId, repositories, action, reason } of plan) {
    console.info(
      `${TAG} ${idpOrganizationId}: ${repositories} repositories, ${action}${reason ? ` (${reason})` : ""}`,
    );
  }
  const toPurge = plan.filter(({ action }) => action === "purge");
  console.info(
    `${TAG} ${plan.length} soft-deleted workspaces, ${toPurge.length} to purge, ${plan.length - toPurge.length} skipped${apply ? "" : " (dry run, pass --apply --backup <path> to purge)"}`,
  );

  if (!apply) return;

  const result = await applyBackfill(dbPool, plan);
  console.info(
    `${TAG} purged ${result.purged} workspaces, ${result.repositoriesDeleted} repositories, their storage recorded for the API's sweep (every 10 minutes)`,
  );
};

run()
  .catch((err) => {
    console.error(`${TAG} failed:`, describeError(err));
    process.exitCode = 1;
  })
  .finally(() => pgPool.end().catch(() => undefined));
