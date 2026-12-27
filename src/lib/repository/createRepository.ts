import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { lockActiveUser } from "lib/auth/activeUser";
import { confirmMembership } from "lib/auth/organizationMembership";
import {
  INSUFFICIENT_ROLE_MESSAGE,
  organizationRepositoryCreateDenial,
} from "lib/auth/organizationRoles";
import { repositoryRedirectTable, repositoryTable } from "lib/db/schema";
import { isWithinLimit } from "lib/entitlements";
import { idStorageKey, repositoryService } from "lib/git";
import { isSafePathSegment, isValidRepositorySlug } from "lib/git/pathSegments";
import {
  FEATURE_KEYS,
  billingBypassOrgIds,
} from "lib/graphql/plugins/authorization/constants";
import describeError from "lib/logging/describeError";
import events from "lib/providers";
import { NAME_UNAVAILABLE_MESSAGE, isAnothersFormerPath } from "./formerPath";
import {
  PRIVATE_REPOSITORY_LIMIT_MESSAGE,
  lockWorkspacePrivateRepositories,
  roomForPrivateRepository,
} from "./privateRepositoryLimit";
import { recordStoragePurge } from "./storagePurge";

import type { OrganizationClaim } from "@omnidotdev/providers";
import type { ClaimsSource } from "lib/auth/resolveUserFromToken";
import type { dbPool } from "lib/db/db";

/**
 * Repository creation.
 *
 * The single correct way to create a repository: it enforces organization
 * membership with an owner or admin role, the private-repository entitlement, writes the row, and
 * initializes git storage on disk. The auto-generated `createRepository`
 * mutation is hidden precisely because it does only the row, leaving a
 * repository that can never be cloned or pushed to.
 *
 * Shared by the GraphQL mutation and the MCP tool so the two cannot drift, in
 * the same shape as `pullRequestService.createPullRequest`.
 */

/** What a caller may specify about the repository */
interface CreateRepositoryInput {
  name: string;
  slug: string;
  description?: string | null;
  visibility?: "public" | "private";
  defaultBranch?: string;
  organizationId?: string | null;
}

export interface CreateRepositoryArgs {
  /** Authenticated caller; null is rejected */
  observer: { id: string } | null;
  /** Organization claims the caller acts under */
  organizations: OrganizationClaim[];
  /**
   * Where `organizations` came from. Only claims the identity provider vouched
   * for are mirrored; null (unknown) mirrors nothing
   */
  claimsSource: ClaimsSource | null;
  input: CreateRepositoryInput;
  db: typeof dbPool;
  /** Seam for tests; defaults to real on-disk initialization */
  initStorage?: (owner: string, name: string) => Promise<boolean>;
  /** Seam for tests; defaults to the real entitlement check */
  checkLimit?: (
    organizationId: string,
    currentCount: number,
  ) => Promise<boolean>;
}

/** Result of a creation attempt; `error` is null on success */
export interface CreateRepositoryResult {
  rowId: string | null;
  slug: string | null;
  ownerUsername: string | null;
  organizationSlug: string | null;
  error: string | null;
}

const failure = (error: string): CreateRepositoryResult => ({
  rowId: null,
  slug: null,
  ownerUsername: null,
  organizationSlug: null,
  error,
});

export const createRepository = async ({
  observer,
  organizations,
  claimsSource,
  input,
  db,
  initStorage = (owner, name) => repositoryService.init(owner, name),
  checkLimit = (organizationId, currentCount) =>
    isWithinLimit(
      { organizationId },
      FEATURE_KEYS.MAX_PRIVATE_REPOS,
      currentCount,
      billingBypassOrgIds,
    ),
}: CreateRepositoryArgs): Promise<CreateRepositoryResult> => {
  if (!observer) return failure("Unauthorized");

  const {
    name,
    slug,
    description,
    visibility = "public",
    defaultBranch = "master",
    organizationId,
  } = input;

  // The slug builds the clone URL ({owner}/{slug}.git), so a slug that is
  // not a plain identifier (a separator, a traversal segment) is refused
  // before anything is written
  if (!isValidRepositorySlug(slug)) return failure("Invalid slug");

  // The creator's username is the owner segment of the clone URL, so an owner
  // that is not a single safe path segment is refused before anything is
  // written too
  const creator = await db.query.userTable.findFirst({
    where: (table, { eq: eqOp }) => eqOp(table.id, observer.id),
    columns: { username: true },
  });
  if (!creator || !isSafePathSegment(creator.username)) {
    return failure("Invalid owner");
  }

  if (organizationId) {
    const organization = await db.query.organizationTable.findFirst({
      where: (table, { eq: eqOp }) => eqOp(table.id, organizationId),
    });

    if (!organization) return failure("Workspace not found");

    // Membership and role come from the caller's claims, which for an access
    // token are served from the membership mirror rather than a live token. A
    // non-member learns nothing beyond "Unauthorized"
    const denial = organizationRepositoryCreateDenial(
      organizations,
      organization.idpOrganizationId,
    );
    if (denial === "not_member") return failure("Unauthorized");
    if (denial === "insufficient_role") {
      return failure(INSUFFICIENT_ROLE_MESSAGE);
    }

    // Mirror the creator's membership now. A workspace repository is read
    // through membership (its creator included, see repositoryAuthority), and
    // the GraphQL read filter and access tokens read the mirror, which would
    // otherwise wait for the creator's next membership sync. Only from claims
    // the identity provider vouched for: an access token's claims were read
    // from this very mirror, so writing them back could re-create a
    // membership a removal deleted mid-request, stamped as session-confirmed
    const claim =
      claimsSource === "identity"
        ? organizations.find((org) => org.id === organization.idpOrganizationId)
        : undefined;
    if (claim) {
      // Only a missing row is added; an existing one is left to the session
      // sync, which keeps its roles and timestamps current
      await confirmMembership(
        db,
        {
          userId: observer.id,
          organizationId,
          roles: claim.roles,
          syncedAt: new Date().toISOString(),
        },
        { refresh: false },
      );
    }
  }

  // The catalog limit governs private repositories only, so public ones are
  // unlimited and are not counted. A private one is counted and inserted under
  // the workspace's lock, so racing creations (or a make-private, or a move
  // in) cannot together pass the plan
  //
  // Storage is kept under the repository's id, so the id is chosen here and
  // the row says so from the start
  const id = randomUUID();
  const repository = await db.transaction(async (tx) => {
    // An account deleted meanwhile gets no repository (see `lockActiveUser`)
    if (!(await lockActiveUser(tx, observer.id))) return "owner_gone" as const;
    if (await isAnothersFormerPath(tx, observer.id, slug)) {
      return "name_unavailable" as const;
    }

    if (organizationId && visibility === "private") {
      await lockWorkspacePrivateRepositories(tx, organizationId);
      if (!(await roomForPrivateRepository(tx, organizationId, checkLimit))) {
        return "limit_reached" as const;
      }
    }

    const [row] = await tx
      .insert(repositoryTable)
      .values({
        id,
        storageKey: id,
        name,
        slug,
        description,
        visibility,
        defaultBranch,
        ownerId: observer.id,
        organizationId: organizationId || null,
      })
      .returning();
    return row ?? null;
  });

  if (repository === "owner_gone") return failure("Unauthorized");
  if (repository === "name_unavailable") {
    return failure(NAME_UNAVAILABLE_MESSAGE);
  }
  if (repository === "limit_reached") {
    return failure(PRIVATE_REPOSITORY_LIMIT_MESSAGE);
  }
  if (!repository) return failure("Failed to create repository");

  const fullRepository = await db.query.repositoryTable.findFirst({
    where: (table, { eq: eqOp }) => eqOp(table.id, repository.id),
    with: { owner: true, organization: true },
  });

  if (!fullRepository) return failure("Failed to fetch repository");

  // Outside the transaction above: storage may be slow to answer, and nothing
  // may wait on its locks meanwhile
  const storage = idStorageKey(repository.id);
  if (!(await initStorage(storage.owner, storage.name))) {
    // Roll the row back rather than leaving a repository that cannot be cloned
    // and a slug that stays taken. A failed answer does not mean nothing was
    // set up (it may have come too late), so whatever is there gets removed
    await db.transaction(async (tx) => {
      await recordStoragePurge(tx, repository.id);
      await tx
        .delete(repositoryTable)
        .where(eq(repositoryTable.id, repository.id));
    });

    return failure("Failed to initialize git repository");
  }

  // The path is this repository's now. A redirect left there by an earlier one
  // would lead back to that one if this were ever renamed or deleted
  if (fullRepository.owner) {
    await db
      .delete(repositoryRedirectTable)
      .where(
        and(
          eq(
            repositoryRedirectTable.ownerUsername,
            fullRepository.owner.username,
          ),
          eq(repositoryRedirectTable.slug, slug),
        ),
      );
  }

  events
    .emit({
      type: "arbor.repository.created",
      data: {
        repositoryId: fullRepository.id,
        name,
        slug,
        visibility,
        ownerId: observer.id,
        organizationId: organizationId || null,
      },
      organizationId: organizationId || observer.id,
      subject: fullRepository.id,
    })
    .catch((err) =>
      console.warn("[arbor] Event emit failed", describeError(err)),
    );

  return {
    rowId: fullRepository.id,
    slug: fullRepository.slug,
    ownerUsername: fullRepository.owner?.username ?? null,
    organizationSlug: fullRepository.organization?.slug ?? null,
    error: null,
  };
};
