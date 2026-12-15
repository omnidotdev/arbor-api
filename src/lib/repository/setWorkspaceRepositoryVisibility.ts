import { and, eq } from "drizzle-orm";

import { organizationRepositoryCreateDenial } from "lib/auth/organizationRoles";
import { repositoryTable } from "lib/db/schema";
import { indexRepository, isSearchEnabled } from "lib/search";
import { isFirstPartyServiceUser } from "./createWorkspaceRepository";
import {
  PRIVATE_REPOSITORY_LIMIT_MESSAGE,
  makeWorkspaceRepositoryPrivate,
} from "./privateRepositoryLimit";

import type { ResolvedUser } from "lib/auth/resolveUserFromToken";
import type { dbPool } from "lib/db/db";
import type { SelectRepository, SelectUser } from "lib/db/schema";
import type { PrivateRepositoryLimitCheck } from "./privateRepositoryLimit";

/**
 * Set a workspace repository's visibility, for a first-party product acting
 * with a member's token (the same model as `createWorkspaceRepository`).
 *
 * Keystone keeps a hosted site's source in a repository the workspace owns
 * and holds only `write` on it, which does not reach repository settings. A
 * member who is an owner or admin of the workspace (the role that
 * administers its repositories) asks Keystone to make the repository private
 * or public, and Keystone relays it here. The product must manage the
 * repository (hold write on it), so it can only change what it already
 * manages, and only when a member who controls the workspace asks.
 *
 * Making a repository private must fit the workspace's plan
 * (`max_private_repos`), exactly as creating a private one does, and is
 * counted and written atomically (`makeWorkspaceRepositoryPrivate`), so
 * concurrent requests cannot together exceed it. Idempotent: a repository
 * already at the requested visibility is reported unchanged.
 */

type RepositoryVisibility = "public" | "private";

interface SetWorkspaceRepositoryVisibilityInput {
  /** The workspace the repository is in, as its identity-provider id */
  idpOrganizationId: string;
  slug: string;
  visibility: RepositoryVisibility;
}

export interface SetWorkspaceRepositoryVisibilityResult {
  rowId: string | null;
  slug: string | null;
  visibility: RepositoryVisibility | null;
  error: string | null;
}

export interface SetWorkspaceRepositoryVisibilityArgs {
  /** The calling product's service user (the authenticated observer) */
  observer: Pick<SelectUser, "id" | "identityProviderId"> | null;
  /** The member's access token, presented by the product */
  memberToken: string | null;
  input: SetWorkspaceRepositoryVisibilityInput;
  db: typeof dbPool;
  /** Seam for tests; defaults to identity-provider token resolution */
  resolveMember: (token: string) => Promise<ResolvedUser | null>;
  /** Seam for tests; defaults to the workspace plan's private limit */
  checkLimit?: PrivateRepositoryLimitCheck;
  /** Seam for tests; defaults to refreshing the repository's search entry */
  reindex?: (repository: SelectRepository) => Promise<void>;
}

/** Shown to a member who is not an owner or admin of the workspace */
export const VISIBILITY_ROLE_MESSAGE =
  "Only workspace owners and admins can change a repository's visibility";

const failure = (error: string): SetWorkspaceRepositoryVisibilityResult => ({
  rowId: null,
  slug: null,
  visibility: null,
  error,
});

const isVisibility = (value: unknown): value is RepositoryVisibility =>
  value === "public" || value === "private";

/** Refresh the search entry, which carries visibility, when search is on */
const reindexRepository = async (repository: SelectRepository) => {
  if (isSearchEnabled && repository.organizationId)
    await indexRepository(repository, repository.organizationId);
};

export const setWorkspaceRepositoryVisibility = async ({
  observer,
  memberToken,
  input,
  db,
  resolveMember,
  checkLimit,
  reindex = reindexRepository,
}: SetWorkspaceRepositoryVisibilityArgs): Promise<SetWorkspaceRepositoryVisibilityResult> => {
  // Only a first-party product may act for a member
  if (!observer || !isFirstPartyServiceUser(observer)) {
    return failure("Unauthorized");
  }
  if (!memberToken) return failure("A member token is required");
  if (!isVisibility(input.visibility)) return failure("Invalid visibility");

  const member = await resolveMember(memberToken);
  if (!member) return failure("Unauthorized");

  // A workspace the member is not in reads as not found
  const denial = organizationRepositoryCreateDenial(
    member.organizations,
    input.idpOrganizationId,
  );
  if (denial === "not_member") return failure("Unauthorized");
  if (denial !== null) return failure(VISIBILITY_ROLE_MESSAGE);

  const organization = await db.query.organizationTable.findFirst({
    where: (table, { eq: eqOp }) =>
      eqOp(table.idpOrganizationId, input.idpOrganizationId),
    columns: { id: true, deletedAt: true },
  });
  if (!organization || organization.deletedAt) {
    return failure("Repository not found");
  }

  const repository = await db.query.repositoryTable.findFirst({
    where: (table, { eq: eqOp, and: andOp }) =>
      andOp(
        eqOp(table.organizationId, organization.id),
        eqOp(table.slug, input.slug),
      ),
    columns: { id: true, slug: true, visibility: true },
    with: {
      collaborators: {
        where: (table, { eq: eqOp }) => eqOp(table.userId, observer.id),
        columns: { permission: true },
      },
    },
  });
  // The product only changes repositories it manages
  const grant = repository?.collaborators[0]?.permission;
  if (!repository || (grant !== "write" && grant !== "admin")) {
    return failure("Repository not found");
  }

  const result: SetWorkspaceRepositoryVisibilityResult = {
    rowId: repository.id,
    slug: repository.slug,
    visibility: input.visibility,
    error: null,
  };
  if (repository.visibility === input.visibility) return result;

  let updated: SelectRepository | undefined;
  if (input.visibility === "private") {
    const outcome = await makeWorkspaceRepositoryPrivate(
      db,
      { organizationId: organization.id, repositoryId: repository.id },
      checkLimit,
    );
    if (outcome.status === "limit_reached") {
      return failure(PRIVATE_REPOSITORY_LIMIT_MESSAGE);
    }
    if (outcome.status === "not_found") return failure("Repository not found");
    // Made private by a concurrent request in the meantime
    if (outcome.status === "already_private") return result;
    updated = outcome.repository;
  } else {
    [updated] = await db
      .update(repositoryTable)
      .set({ visibility: "public", updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(repositoryTable.id, repository.id),
          eq(repositoryTable.organizationId, organization.id),
        ),
      )
      .returning();
  }
  if (!updated) return failure("Repository not found");

  // Best-effort: search catches up on the next update if this fails
  await reindex(updated).catch((error) =>
    console.error("[Repository] Visibility reindex failed:", error),
  );

  return result;
};
