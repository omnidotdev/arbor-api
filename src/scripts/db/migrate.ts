/**
 * @file Run database migrations on boot via the shared resilient runner.
 *
 * Uses `@omnidotdev/providers/db` `runMigrations`, which self-heals migration
 * tracker drift (reconciles already-applied migrations instead of hard-failing
 * on a re-applied non-idempotent statement such as `CREATE POLICY ... already
 * exists`).
 */

import { runMigrations } from "@omnidotdev/providers/db";

import describeError, { stackFrames } from "lib/logging/describeError";

try {
  await runMigrations();
} catch (err) {
  console.error(
    [
      "[Migrate] Migration failed: " + describeError(err),
      ...stackFrames(err),
    ].join("\n"),
  );
  process.exit(1);
}
