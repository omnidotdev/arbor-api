import { organizationRepositoryCreateDenial } from "lib/auth/organizationRoles";

import type { dbPool } from "lib/db/db";

/**
 * Who holds a repository owner's powers, and who administers it.
 *
 * A repository records the user who created it (`owner_id`). A personal
 * repository is theirs outright. A workspace repository belongs to the
 * workspace: its recorded owner keeps owner powers only while still a member
 * of that workspace (a publisher who leaves keeps nothing), and the
 * workspace's owners and admins administer it (settings, visibility,
 * collaborators, branch protection, delete) whoever created it.
 *
 * Membership and roles come from the caller's organization claims: an IDP
 * session's own, or for a personal access token the membership mirror (see
 * `organizationMembership`), the same source every other organization check
 * reads.
 */

/** The facts the owner and administrator rules read */
export interface RepositoryOwnership {
  ownerId: string;
  /** The owning workspace's identity-provider id, null when personal */
  organizationIdpId: string | null;
}

/** The claim shape the rules read */
export interface RoleClaim {
  id: string;
  roles: string[];
}

/**
 * Ownership facts from a repository row loaded with its organization.
 *
 * A workspace repository whose organization did not load gets an id no claim
 * carries, so the rules fail closed rather than treat it as personal
 */
export const toRepositoryOwnership = (row: {
  ownerId: string;
  organizationId: string | null;
  organization?: { idpOrganizationId: string } | null;
}): RepositoryOwnership => ({
  ownerId: row.ownerId,
  organizationIdpId: row.organizationId
    ? (row.organization?.idpOrganizationId ?? "")
    : null,
});

/**
 * Whether the user holds the repository owner's powers: its recorded owner,
 * and for a workspace repository still a member of that workspace
 */
export const holdsOwnerPowers = (
  repository: RepositoryOwnership,
  userId: string,
  organizations: RoleClaim[],
): boolean =>
  repository.ownerId === userId &&
  (repository.organizationIdpId === null ||
    organizations.some((org) => org.id === repository.organizationIdpId));

/**
 * Whether the user is an owner or admin of the workspace the repository
 * belongs to. Never true for a personal repository
 */
export const administersRepositoryWorkspace = (
  repository: RepositoryOwnership,
  organizations: RoleClaim[],
): boolean =>
  repository.organizationIdpId !== null &&
  organizationRepositoryCreateDenial(
    organizations,
    repository.organizationIdpId,
  ) === null;

/**
 * Whether the user may administer the repository as its owner would: hold
 * its owner's powers, or administer its workspace. A collaborator's `admin`
 * permission is checked by callers that honor it, since not every owner-only
 * action extends to collaborators
 */
export const administersRepository = (
  repository: RepositoryOwnership,
  userId: string,
  organizations: RoleClaim[],
): boolean =>
  holdsOwnerPowers(repository, userId, organizations) ||
  administersRepositoryWorkspace(repository, organizations);

/** What one user holds on one repository, as the mutation gates read it */
export interface RepositoryStanding {
  visibility: string;
  /** Holds the owner's powers or administers the workspace */
  administers: boolean;
  /** Their collaborator permission, null when not a collaborator */
  collaboratorPermission: string | null;
}

/**
 * Load a user's standing on a repository, or null when it does not exist.
 * `organizations` are the caller's claims, from the request context
 */
export const loadRepositoryStanding = async (
  db: Pick<typeof dbPool, "query">,
  repositoryId: string,
  userId: string,
  organizations: RoleClaim[] | null | undefined,
): Promise<RepositoryStanding | null> => {
  const row = await db.query.repositoryTable.findFirst({
    where: (table, { eq }) => eq(table.id, repositoryId),
    columns: { ownerId: true, organizationId: true, visibility: true },
    with: {
      organization: { columns: { idpOrganizationId: true } },
      collaborators: {
        where: (table, { eq }) => eq(table.userId, userId),
        columns: { permission: true },
      },
    },
  });

  if (!row) return null;

  return {
    visibility: row.visibility,
    administers: administersRepository(
      toRepositoryOwnership(row),
      userId,
      organizations ?? [],
    ),
    collaboratorPermission: row.collaborators[0]?.permission ?? null,
  };
};

/** Write: administer the repository, or collaborate with write or admin */
export const standingWrites = (standing: RepositoryStanding | null): boolean =>
  !!standing &&
  (standing.administers ||
    standing.collaboratorPermission === "write" ||
    standing.collaboratorPermission === "admin");

/** Admin: administer the repository, or collaborate with admin */
export const standingAdministers = (
  standing: RepositoryStanding | null,
): boolean =>
  !!standing &&
  (standing.administers || standing.collaboratorPermission === "admin");
