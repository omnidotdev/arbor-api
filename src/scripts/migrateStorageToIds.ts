/**
 * @file One-shot: move every existing repository's git storage to its id.
 *
 * ============================ OPERATOR SCRIPT ============================
 * New repositories are stored at `_id/<id>.git`. Older ones are still at
 * `<owner>/<slug>.git`, with `repository.storage_key` null. This moves them:
 * per repository it locks the row, renames the directory and sets
 * `storage_key`, so clone URLs, history and refs stay exactly as they are.
 *
 * Dry run by default: it lists every repository with its current and new path
 * and what a move would do, and changes nothing. `--apply` moves, and requires
 * `--backup <path>` naming a non-empty database dump taken first. Take a copy
 * of the arbor-git volume too: the dump holds no git data.
 *
 * Safe to stop and to run again. A repository is skipped once it is moved, and
 * one whose directory moved without its row saying so is finished. When both
 * paths exist, or neither does, it is listed and left alone. At the end every
 * repository is checked again, and the exit code is 0 only when all of them
 * are stored under their id.
 *
 * Run it only inside the arbor-api pod, with every arbor-api replica on a
 * version that has this file, and with an arbor-git that has
 * `MoveRepositoryStorage` (the dry run fails otherwise). Pick a quiet moment
 * and merge nothing to arbor-api or arbor-git meanwhile, since both deploy from
 * `master`. A push that is running is waited for; a git
 * request that lands in the milliseconds of a move fails, and works when it is
 * repeated.
 *
 *   kubectl -n fractal-arbor exec deploy/arbor-api -- \
 *     bun run src/scripts/migrateStorageToIds.ts
 *   kubectl -n fractal-arbor exec deploy/arbor-api -- \
 *     bun run src/scripts/migrateStorageToIds.ts --apply --backup <path in pod>
 *
 * `--revert` goes the other way, and also returns a repository whose move
 * stopped half way. It is needed only before returning to a version that does
 * not read `storage_key`. `not-adopted` means the storage under the id is gone
 * while something is at the owner path: find out whose it is before anything
 * else, since it is never taken over.
 * ========================================================================
 */

import { stat } from "node:fs/promises";

import { dbPool, pgPool } from "lib/db/db";
import { isArborGitEnabled } from "lib/git/grpcClient";
import { gitStorageConfig } from "lib/git/storage.config";
import { describeError } from "lib/idp/deletionTransaction";
import {
  StorageMoveUnsupportedError,
  countStorage,
  migrateStorage,
  unsettled,
  verifyStorage,
} from "lib/repository/migrateStorage";

import type { MigrationResult } from "lib/repository/migrateStorage";

const TAG = "[MigrateStorageToIds]";

const FLAGS = new Set(["--apply", "--backup", "--revert"]);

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

const refuse = (reason: string) => {
  console.error(`${TAG} ${reason}`);
  process.exitCode = 1;
};

const describe = (result: MigrationResult) =>
  `${TAG} ${result.outcome}: ${result.repositoryId} ${result.clonePath} (${result.from} -> ${result.to})${
    result.error ? ` ${JSON.stringify(result.error)}` : ""
  }`;

const run = async () => {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const direction = args.includes("--revert") ? "to-owner" : "to-id";

  // A misspelled flag must not turn into a run nobody asked for
  const backupIndex = args.indexOf("--backup");
  const unknown = args.filter(
    (arg, index) =>
      !FLAGS.has(arg) && !(backupIndex >= 0 && index === backupIndex + 1),
  );
  if (unknown.length > 0) return refuse(`unknown argument ${unknown[0]}`);
  if (apply && !(await backupPath(args)))
    return refuse(
      "--apply needs --backup <path> naming a non-empty database dump taken first",
    );
  // Only where the API runs, with its real database and storage
  if (!process.env.KUBERNETES_SERVICE_HOST)
    return refuse(
      "run this inside the arbor-api pod, not locally (see the header of this file)",
    );
  const before = await countStorage(dbPool);
  console.info(
    `${TAG} storage: ${isArborGitEnabled() ? "arbor-git" : `local volume ${gitStorageConfig.repositoriesPath}`}`,
  );
  console.info(
    `${TAG} ${before.byId} repositories stored under their id, ${before.byOwner} under their owner`,
  );

  const results = await migrateStorage(dbPool, { direction, apply }, (result) =>
    console.info(describe(result)),
  );
  const count = (outcome: MigrationResult["outcome"]) =>
    results.filter((result) => result.outcome === outcome).length;
  const open = unsettled(results);
  console.info(
    `${TAG} ${count("moved") + count("already-moved")} ${apply ? "moved" : "to move"}, ${count("done")} already done, ${open.length} need attention${
      apply ? "" : " (dry run, pass --apply --backup <path> to move)"
    }`,
  );

  if (!apply) {
    if (open.length > 0) process.exitCode = 1;
    return;
  }

  const wrong = await verifyStorage(dbPool, { direction });
  for (const result of wrong)
    console.error(`${TAG} not verified: ${describe(result)}`);
  const after = await countStorage(dbPool);
  console.info(
    `${TAG} verified ${results.length - count("gone") - wrong.length} of ${results.length - count("gone")}; ${after.byId} repositories stored under their id, ${after.byOwner} under their owner`,
  );
  if (open.length > 0 || wrong.length > 0) {
    refuse(
      "not finished: see the repositories listed above, then run it again",
    );
  }
};

run()
  .catch((err) => {
    if (err instanceof StorageMoveUnsupportedError)
      return refuse(
        "this arbor-git cannot move storage yet, deploy the version that can first",
      );
    console.error(`${TAG} failed:`, describeError(err));
    process.exitCode = 1;
  })
  .finally(() => pgPool.end().catch(() => undefined));
