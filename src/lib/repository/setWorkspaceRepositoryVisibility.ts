import { organizationRepositoryCreateDenial } from "lib/auth/organizationRoles";
import describeError from "lib/logging/describeError";
import { isFirstPartyServiceUser } from "./createWorkspaceRepository";
import { PRIVATE_REPOSITORY_LIMIT_MESSAGE } from "./privateRepositoryLimit";
import {
  changeRepositoryVisibility,
  failure,
  isVisibility,
  reindexRepository,
} from "./setRepositoryVisibility";

import type { ResolvedUser } from "lib/auth/resolveUserFromToken";
import type { dbPool } from "lib/db/db";
import type { SelectRepository, SelectUser } from "lib/db/schema";
import type { PrivateRepositoryLimitCheck } from "./privateRepositoryLimit";
import type {
  RepositoryVisibility,
  SetRepositoryVisibilityResult,
} from "./setRepositoryVisibility";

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

interface SetWorkspaceRepositoryVisibilityInput {
  /** The workspace the repository is in, as its identity-provider id */
  idpOrganizationId: string;
  slug: string;
  visibility: RepositoryVisibility;
}

export type SetWorkspaceRepositoryVisibilityResult =
  SetRepositoryVisibilityResult;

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
  const change = await changeRepositoryVisibility(
    db,
    { ...repository, organizationId: organization.id },
    input.visibility,
    checkLimit,
  );
  if (change.status === "limit_reached") {
    return failure(PRIVATE_REPOSITORY_LIMIT_MESSAGE);
  }
  if (change.status === "not_found") return failure("Repository not found");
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
