/**
 * @file Reproducible, idempotent seed of first-party service users.
 *
 * Upserts the `user` rows for Arbor service users (see `lib/auth/serviceUsers`)
 * on a fresh or rebuilt database. Run as a post-migrate boot step, before the
 * server serves, so a service principal (e.g. Keystone's publisher) survives a
 * database rebuild instead of silently disappearing.
 *
 * Safe for production and safe to re-run (see `lib/auth/serviceUserSeed`):
 *  - Insert-if-missing on any unique key: never touches an existing row, any
 *    PAT minted for it, or another account that already holds a service
 *    user's username or email (that user is logged as a conflict and skipped).
 *    Steady state is a no-op.
 *  - Mints NO credential: the long-lived write PAT each principal uses is minted
 *    out-of-band by `scripts/mintServiceUserPat.ts` (a one-shot operator step),
 *    so no secret is ever written to a pod log by this boot seed.
 *  - Fail-safe: each user's errors are logged and swallowed on their own, so one
 *    bad row neither skips the others nor blocks the server from starting.
 *
 * It logs each principal's LOCAL `user.id` (a non-secret identifier). That id,
 * not the Gatekeeper sub, is what the Arbor beta gate
 * (`ARBOR_BETA_WHITELIST_USER_IDS`), RLS, and PAT ownership key on, so an
 * operator reads it from the boot log to admit the principal.
 */

import { seedServiceUsers } from "lib/auth/serviceUserSeed";
import describeError from "lib/logging/describeError";

// Never fail the boot chain over the service-user seed
seedServiceUsers().catch((err) => {
  console.error("[SeedServiceUsers] error (continuing):", describeError(err));
});
