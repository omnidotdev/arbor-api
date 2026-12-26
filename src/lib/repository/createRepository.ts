import { and, eq } from "drizzle-orm";

import {
  INSUFFICIENT_ROLE_MESSAGE,
  organizationRepositoryCreateDenial,
} from "lib/auth/organizationRoles";
import {
  organizationMemberTable,
  repositoryRedirectTable,
  repositoryTable,
  userTable,
} from "lib/db/schema";
import { isWithinLimit } from "lib/entitlements";
import { repositoryService, resolveStorageOwner } from "lib/git";
import { isSafePathSegment, isValidRepositorySlug } from "lib/git/pathSegments";
import {
  FEATURE_KEYS,
  billingBypassOrgIds,
} from "lib/graphql/plugins/authorization/constants";
import { isPlaceholderEmail } from "lib/idp/placeholder";
import { storagePathPending } from "lib/idp/storageTasks";
import events from "lib/providers";
import {
  PRIVATE_REPOSITORY_LIMIT_MESSAGE,
  lockWorkspacePrivateRepositories,
  roomForPrivateRepository,
} from "./privateRepositoryLimit";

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
  initStorage?: (owner: string, slug: string) => Promise<boolean>;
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
  initStorage = (owner, slug) => repositoryService.init(owner, slug),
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

  // The slug builds the storage path ({owner}/{slug}.git), so a slug that is
  // not a plain identifier (a separator, a traversal segment) is refused
  // before anything is written
  if (!isValidRepositorySlug(slug)) return failure("Invalid slug");

  // The creator's username is the owner segment of the storage path, so an
  // owner that is not a single safe path segment is refused before anything
  // is written too (checked again on the created row below)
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
      const confirmedAt = new Date().toISOString();
      await db
        .insert(organizationMemberTable)
        .values({
          userId: observer.id,
          organizationId,
          roles: claim.roles,
          syncedAt: confirmedAt,
          sessionConfirmedAt: confirmedAt,
        })
        .onConflictDoNothing({
          target: [
            organizationMemberTable.userId,
            organizationMemberTable.organizationId,
          ],
        });
    }
  }

  // The catalog limit governs private repositories only, so public ones are
  // unlimited and are not counted. A private one is counted and inserted under
  // the workspace's lock, so racing creations (or a make-private, or a move
  // in) cannot together pass the plan
  const repository = await db.transaction(async (tx) => {
    // The creator's row, held until commit: an account deletion locks it to
    // update, so it either waits for this repository (and deletes or keeps
    // it like any other) or has finished, and the row is its placeholder
    const [owner] = await tx
      .select({ username: userTable.username, email: userTable.email })
      .from(userTable)
      .where(eq(userTable.id, observer.id))
      .for("share");
    if (!owner || isPlaceholderEmail(owner.email)) return "owner_gone" as const;

    // Storage at this path that a deletion has not finished removing (or
    // moving away) would otherwise become the new repository's history
    if (await storagePathPending(tx, owner.username, slug)) {
      return "path_pending" as const;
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
  if (repository === "path_pending") {
    return failure(
      "This repository name is not available yet. Try again in a few minutes.",
    );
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

  // Storage is keyed by the owning user's username: an organization repository
  // is still addressed as {ownerUsername}/{slug}
  const ownerSlug = await resolveStorageOwner(fullRepository, db);
  if (!ownerSlug || !isSafePathSegment(ownerSlug)) {
    // Roll the row back: an owner with no safe storage path can never hold
    // this repository's storage
    await db
      .delete(repositoryTable)
      .where(eq(repositoryTable.id, repository.id));

    return failure("Invalid owner");
  }

  if (!(await initStorage(ownerSlug, fullRepository.slug))) {
    // Roll the row back rather than leaving a repository that cannot be cloned
    // and a slug that stays taken
    await db
      .delete(repositoryTable)
      .where(eq(repositoryTable.id, repository.id));

    return failure("Failed to initialize git repository");
  }

  // The path now holds this repository's storage, so it takes over from any
  // redirect left there. Not before: a failed initialization rolls the row
  // back, and the redirect must keep working then
  await db
    .delete(repositoryRedirectTable)
    .where(
      and(
        eq(repositoryRedirectTable.ownerUsername, ownerSlug),
        eq(repositoryRedirectTable.slug, fullRepository.slug),
      ),
    );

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
    .catch((err) => console.warn("[arbor] Event emit failed", err));

  return {
    rowId: fullRepository.id,
    slug: fullRepository.slug,
    ownerUsername: fullRepository.owner?.username ?? null,
    organizationSlug: fullRepository.organization?.slug ?? null,
    error: null,
  };
};
