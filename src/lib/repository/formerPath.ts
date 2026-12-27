import { and, eq, lt } from "drizzle-orm";

import { repositoryRedirectTable, userTable } from "lib/db/schema";

import type { dbPool } from "lib/db/db";

/** Shown when a clone path still leads to someone else's repository */
export const NAME_UNAVAILABLE_MESSAGE =
  "This repository name is not available. Choose another one";

/**
 * Whether `{username}/{slug}` still leads to a repository from before this
 * user had the username.
 *
 * A username is freed when its account is deleted, while the clone URLs of
 * the repositories it left keep working as redirects. A repository really at
 * the path would take those URLs over, so whoever has the username next cannot
 * put one there. A username never changes, so a redirect older than the account
 * was never this user's. One of their own, left when their repository moved
 * away, stops nothing
 */
export const isAnothersFormerPath = async (
  db: Pick<typeof dbPool, "select">,
  userId: string,
  slug: string,
): Promise<boolean> => {
  const rows = await db
    .select({ id: repositoryRedirectTable.id })
    .from(repositoryRedirectTable)
    .innerJoin(
      userTable,
      eq(userTable.username, repositoryRedirectTable.ownerUsername),
    )
    .where(
      and(
        eq(userTable.id, userId),
        eq(repositoryRedirectTable.slug, slug),
        lt(repositoryRedirectTable.createdAt, userTable.createdAt),
      ),
    )
    .limit(1);
  return rows.length > 0;
};
