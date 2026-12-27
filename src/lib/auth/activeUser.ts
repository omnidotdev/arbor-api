import { eq } from "drizzle-orm";

import { userTable } from "lib/db/schema";
import { isDeletedAccount } from "lib/idp/deletedAccount";

import type { dbPool } from "lib/db/db";

/**
 * Hold a user's row until the transaction ends, and answer null when the
 * account is gone or was deleted.
 *
 * A write made for a user on an earlier read of them can wait behind that
 * account's deletion, which locks the row for update, and then land on what is
 * left of the account. Taken first, this lock makes the write either commit
 * before the deletion reads what the account has, or wait for it and be
 * refused. `key share` conflicts with that lock only, so a sign-in refreshing
 * the same row never waits here
 */
export const lockActiveUser = async (
  tx: Pick<typeof dbPool, "select">,
  userId: string,
): Promise<{ username: string } | null> => {
  const [user] = await tx
    .select({ username: userTable.username, email: userTable.email })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .for("key share");
  return user && !isDeletedAccount(user) ? { username: user.username } : null;
};
