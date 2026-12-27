import { and, eq, isNull } from "drizzle-orm";

import {
  administersRepository,
  toRepositoryOwnership,
} from "lib/auth/repositoryAuthority";
import { repositoryTable } from "lib/db/schema";
import describeError from "lib/logging/describeError";
import { indexRepository, isSearchEnabled } from "lib/search";
import {
  PRIVATE_REPOSITORY_LIMIT_MESSAGE,
  makeWorkspaceRepositoryPrivate,
} from "./privateRepositoryLimit";

import type { dbPool } from "lib/db/db";
import type { SelectRepository, SelectUser } from "lib/db/schema";
import type { PrivateRepositoryLimitCheck } from "./privateRepositoryLimit";

/**
 * Set a repository's visibility, for a member who administers it.
 *
 * Visibility is not part of `updateRepository`'s patch. Making a workspace
 * repository private must fit the workspace's plan, and that change is
 * counted and written in its own locked transaction
 * (`makeWorkspaceRepositoryPrivate`). Inside a patch it committed before the
 * rest of the update ran, so an update that then failed (a duplicate name,
 * say) reported an error while the repository had already become private.
 * Here the visibility change is the only write, so it lands whole or not at
 * all.
 */

export type RepositoryVisibility = "public" | "private";

export interface SetRepositoryVisibilityResult {
  rowId: string | null;
  slug: string | null;
  visibility: RepositoryVisibility | null;
  error: string | null;
}

export const failure = (error: string): SetRepositoryVisibilityResult => ({
  rowId: null,
  slug: null,
  visibility: null,
  error,
});

export const isVisibility = (value: unknown): value is RepositoryVisibility =>
  value === "public" || value === "private";

/** Refresh the search entry, which carries visibility, when search is on */
export const reindexRepository = async (repository: SelectRepository) => {
  if (isSearchEnabled && repository.organizationId)
    await indexRepository(repository, repository.organizationId);
};

/** What `changeRepositoryVisibility` did */
type VisibilityChange =
  | { status: "changed"; repository: SelectRepository }
  | { status: "unchanged" }
  | { status: "limit_reached" }
  | { status: "not_found" };

/**
 * Change one repository's visibility, as its only write. Making a workspace
 * repository private goes through the workspace's lock and plan limit; every
 * other change is a single update
 */
export const changeRepositoryVisibility = async (
  db: typeof dbPool,
  repository: Pick<SelectRepository, "id" | "organizationId" | "visibility">,
  visibility: RepositoryVisibility,
  checkLimit?: PrivateRepositoryLimitCheck,
): Promise<VisibilityChange> => {
  if (repository.visibility === visibility) return { status: "unchanged" };

  if (visibility === "private" && repository.organizationId) {
    const outcome = await makeWorkspaceRepositoryPrivate(
      db,
      {
        organizationId: repository.organizationId,
        repositoryId: repository.id,
      },
      checkLimit,
    );
    if (outcome.status === "made_private") {
      return { status: "changed", repository: outcome.repository };
    }
    // Made private by a concurrent request in the meantime
    if (outcome.status === "already_private") return { status: "unchanged" };
    return outcome;
  }

  // Only where the repository still lives: one moved meanwhile is not found
  const [updated] = await db
    .update(repositoryTable)
    .set({ visibility, updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(repositoryTable.id, repository.id),
        repository.organizationId
          ? eq(repositoryTable.organizationId, repository.organizationId)
          : isNull(repositoryTable.organizationId),
      ),
    )
    .returning();

  return updated
    ? { status: "changed", repository: updated }
    : { status: "not_found" };
};

export interface SetRepositoryVisibilityArgs {
  observer: Pick<SelectUser, "id"> | null;
  /** The caller's workspace claims */
  organizations: Array<{ id: string; roles: string[] }>;
  input: { rowId: string; visibility: RepositoryVisibility };
  db: typeof dbPool;
  /** Seam for tests; defaults to the workspace plan's private limit */
  checkLimit?: PrivateRepositoryLimitCheck;
  /** Seam for tests; defaults to refreshing the repository's search entry */
  reindex?: (repository: SelectRepository) => Promise<void>;
}

/**
 * Set a repository's visibility. Takes whoever may administer it: its owner
 * (of a workspace repository, while still a member), an owner or admin of its
 * workspace, or an admin collaborator, the same people `updateRepository`
 * takes. Anyone else, and a repository that does not exist, gets the same
 * `Unauthorized`. Idempotent: a repository already at the requested
 * visibility is reported unchanged
 */
export const setRepositoryVisibility = async ({
  observer,
  organizations,
  input,
  db,
  checkLimit,
  reindex = reindexRepository,
}: SetRepositoryVisibilityArgs): Promise<SetRepositoryVisibilityResult> => {
  if (!observer) return failure("Unauthorized");
  if (!isVisibility(input.visibility)) return failure("Invalid visibility");

  const repository = await db.query.repositoryTable.findFirst({
    where: (table, { eq: eqOp }) => eqOp(table.id, input.rowId),
    with: {
      organization: { columns: { idpOrganizationId: true } },
      collaborators: {
        where: (table, { eq: eqOp }) => eqOp(table.userId, observer.id),
        columns: { permission: true },
      },
    },
  });
  if (!repository) return failure("Unauthorized");

  const mayAdminister =
    administersRepository(
      toRepositoryOwnership(repository),
      observer.id,
      organizations,
    ) || repository.collaborators[0]?.permission === "admin";
  if (!mayAdminister) return failure("Unauthorized");

  const result: SetRepositoryVisibilityResult = {
    rowId: repository.id,
    slug: repository.slug,
    visibility: input.visibility,
    error: null,
  };

  const change = await changeRepositoryVisibility(
    db,
    repository,
    input.visibility,
    checkLimit,
  );
  if (change.status === "limit_reached") {
    return failure(PRIVATE_REPOSITORY_LIMIT_MESSAGE);
  }
  if (change.status === "not_found") return failure("Unauthorized");
  if (change.status === "unchanged") return result;

  // Best-effort: search catches up on the next update if this fails
  await reindex(change.repository).catch((error) =>
    console.error(
      "[Repository] Visibility reindex failed:",
      describeError(error),
    ),
  );

  return result;
};
