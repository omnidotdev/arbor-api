import { upsertActiveUser } from "@omnidotdev/providers/deleted-identity";
import { eq } from "drizzle-orm";

import { FIRST_PARTY_SERVICE_USERS } from "lib/auth/serviceUsers";
import { dbPool } from "lib/db/db";
import { userTable } from "lib/db/schema";
import describeError from "lib/logging/describeError";

import type { ServiceUserDef } from "lib/auth/serviceUsers";

/** What the seed did for one service user */
export type ServiceUserSeedOutcome =
  /** Inserted now */
  | { username: string; status: "created"; localId: string }
  /** Its row was already there */
  | { username: string; status: "present"; localId: string }
  /** Another account already holds its username or email, so it was skipped */
  | { username: string; status: "conflict" }
  /** Its Gatekeeper account was deleted, so it was not created again */
  | { username: string; status: "deleted" }
  /** The database refused or failed; logged and skipped */
  | { username: string; status: "failed" };

/**
 * Insert each first-party service user's row if missing, one user at a time.
 *
 * Insert-if-missing on any unique key: an existing row for the same
 * Gatekeeper sub is left as it is, and so is another account that already
 * holds the service user's username or email. That account is never taken
 * over; the service user is reported as a conflict and skipped, so the
 * operator can free the handle. Every failure is caught per user, so one bad
 * row never stops the rest from being seeded. Mints no credential. Never throws
 */
export const seedServiceUsers = async (
  db: Pick<typeof dbPool, "transaction" | "select"> = dbPool,
  users: readonly ServiceUserDef[] = FIRST_PARTY_SERVICE_USERS,
): Promise<ServiceUserSeedOutcome[]> => {
  const outcomes: ServiceUserSeedOutcome[] = [];

  for (const def of users) {
    try {
      const rows = await upsertActiveUser(
        db as typeof dbPool,
        def.identityProviderId,
        (tx) =>
          tx
            .insert(userTable)
            .values({
              identityProviderId: def.identityProviderId,
              username: def.username,
              name: def.name,
              email: def.email,
            })
            .onConflictDoNothing()
            .returning({ id: userTable.id }),
      );
      if (!rows) {
        outcomes.push({ username: def.username, status: "deleted" });
        continue;
      }

      const [inserted] = rows;
      if (inserted) {
        outcomes.push({
          username: def.username,
          status: "created",
          localId: inserted.id,
        });
        continue;
      }

      // Nothing inserted: either this service user's row exists, or another
      // account holds its username or email
      const [existing] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .where(eq(userTable.identityProviderId, def.identityProviderId));

      outcomes.push(
        existing
          ? { username: def.username, status: "present", localId: existing.id }
          : { username: def.username, status: "conflict" },
      );
    } catch (error) {
      console.error(
        `[SeedServiceUsers] ${def.username} failed:`,
        describeError(error),
      );
      outcomes.push({ username: def.username, status: "failed" });
    }
  }

  for (const outcome of outcomes) {
    if (outcome.status === "conflict") {
      console.error(
        `[SeedServiceUsers] ${outcome.username} not seeded: another account holds its username or email. Reserve the handle in Gatekeeper and rename that account, then restart`,
      );
    } else if (outcome.status === "deleted") {
      console.error(
        `[SeedServiceUsers] ${outcome.username} not seeded: its Gatekeeper account was deleted`,
      );
    } else if (outcome.status !== "failed") {
      console.info(
        `[SeedServiceUsers] ${outcome.username} ${
          outcome.status === "created" ? "created" : "already present"
        }; local user id: ${outcome.localId}`,
      );
    }
  }

  return outcomes;
};
