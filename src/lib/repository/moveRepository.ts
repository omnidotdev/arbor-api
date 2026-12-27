import { and, eq } from "drizzle-orm";

import { lockActiveUser } from "lib/auth/activeUser";
import { confirmMembership } from "lib/auth/organizationMembership";
import { repositoryRedirectTable, repositoryTable } from "lib/db/schema";
import { isWithinLimit } from "lib/entitlements";
import {
  getOrganizationStorageBytes,
  getRepositorySize,
  storageKeyFor,
} from "lib/git";
import {
  FEATURE_KEYS,
  billingBypassOrgIds,
} from "lib/graphql/plugins/authorization/constants";
import describeError from "lib/logging/describeError";
import {
  emitProductGrantsRevokedOnMove,
  revokeProductGrantsOnMove,
} from "lib/productGrant/revokeOnMove";
import events from "lib/providers";
import { NAME_UNAVAILABLE_MESSAGE, isAnothersFormerPath } from "./formerPath";
import {
  lockWorkspacePrivateRepositories,
  roomForPrivateRepository,
} from "./privateRepositoryLimit";

import type { ClaimsSource } from "lib/auth/resolveUserFromToken";
import type { dbPool } from "lib/db/db";
import type { StorageKeyRepository } from "lib/git";

/** Shown when the target workspace's plan has no room for a private repository */
const TARGET_PRIVATE_LIMIT_MESSAGE =
  "The target workspace has reached its plan's private repository limit";

/** Thrown inside the move's transaction to roll it back at the private limit */
class TargetPrivateLimitReached extends Error {}

/** Thrown to roll the move back when the member's account was deleted */
class MemberGone extends Error {}

/** Thrown to roll the move back when the storage moved since it was read */
class StorageKeyChanged extends Error {}

/** Result of moving a repository; `error` is null on success */
export interface MoveRepositoryResult {
  rowId: string | null;
  slug: string | null;
  /** Clone path owner (`<owner>/<slug>`) after the move */
  ownerUsername: string | null;
  /** The target workspace's slug, for links into Arbor */
  organizationSlug: string | null;
  /** Clone path owner before the move (still served as a redirect) */
  previousOwnerUsername: string | null;
  error: string | null;
}

export const moveFailure = (error: string): MoveRepositoryResult => ({
  rowId: null,
  slug: null,
  ownerUsername: null,
  organizationSlug: null,
  previousOwnerUsername: null,
  error,
});

export interface MoveRepositoryIntoArgs {
  db: typeof dbPool;
  repository: {
    id: string;
    slug: string;
    ownerId: string;
    visibility: "public" | "private";
    ownerUsername: string | null;
    /** Null while git storage is at `{owner}/{slug}` (see `storageKeyFor`) */
    storageKey: string | null;
  };
  /** The member moving it, who becomes its owner */
  member: { id: string; username: string | null };
  /** Organization memberships to mirror for the member's later git access */
  memberships: Array<{ organizationId: string; roles: string[] }>;
  /**
   * Where the claims behind `memberships` came from. Only claims the identity
   * provider vouched for are mirrored; null (unknown) mirrors nothing
   */
  claimsSource: ClaimsSource | null;
  /** The organization the repository leaves (null for a personal repository) */
  sourceOrganizationId: string | null;
  /** The organization it moves into; null only for a dry run before it exists */
  target: { id: string; slug: string | null } | null;
  /** The target's slug, when the organization row does not exist yet */
  targetSlug?: string | null;
  dryRun: boolean;
  relocate: (owner: string, slug: string, newOwner: string) => Promise<boolean>;
  checkLimit: (
    organizationId: string,
    currentCount: number,
  ) => Promise<boolean>;
  /**
   * Whether the target can take the repository's bytes on top of what it
   * already stores (its plan's `max_storage_bytes`). Throws when the usage
   * cannot be measured, which refuses the move rather than skip the check
   */
  checkStorage: (
    organizationId: string,
    repository: StorageKeyRepository,
  ) => Promise<boolean>;
}

/**
 * Move a repository into an organization, the member moving it becoming its
 * owner. Callers have checked who may move it; this applies the move.
 *
 * The repository keeps its id, history and collaborators. A new owner changes
 * the clone path (`{owner}/{slug}`). Storage keyed on the repository's id stays
 * where it is; storage still at the legacy `{owner}/{slug}` path moves with
 * it, and moves back if the database write fails. The old path is kept as
 * a redirect (for clone, fetch and push, and for links into the old
 * workspace), and a repository that actually lives at a path always wins over
 * a redirect for it. A dry run makes every check and changes nothing
 */
export const moveRepositoryInto = async ({
  db,
  repository,
  member,
  memberships,
  claimsSource,
  sourceOrganizationId,
  target,
  targetSlug,
  dryRun,
  relocate,
  checkLimit,
  checkStorage,
}: MoveRepositoryIntoArgs): Promise<MoveRepositoryResult> => {
  const previousOwner = repository.ownerUsername;
  const newOwner = member.username;
  if (!previousOwner || !newOwner) return moveFailure("Invalid owner");

  // The member's own path must be free for the repository to move onto it
  if (member.id !== repository.ownerId) {
    const clash = await db.query.repositoryTable.findFirst({
      where: (table, { eq: eqOp, and: andOp }) =>
        andOp(
          eqOp(table.ownerId, member.id),
          eqOp(table.slug, repository.slug),
        ),
      columns: { id: true },
    });
    if (clash) {
      return moveFailure(
        "You already have a repository with this name. Rename it first, then move this one.",
      );
    }
    if (await isAnothersFormerPath(db, member.id, repository.slug)) {
      return moveFailure(NAME_UNAVAILABLE_MESSAGE);
    }
  }

  // The slug must be free in the target workspace
  if (target) {
    const taken = await db.query.repositoryTable.findFirst({
      where: (table, { eq: eqOp, and: andOp }) =>
        andOp(
          eqOp(table.organizationId, target.id),
          eqOp(table.slug, repository.slug),
        ),
      columns: { id: true },
    });
    if (taken && taken.id !== repository.id) {
      return moveFailure(
        "A repository with this name already exists in that workspace",
      );
    }
  }

  // The private-repository limit governs the target like a new repository.
  // Checked here to refuse early (and for a dry run), and again under the
  // target's lock in the move's own transaction, which is what holds
  if (
    repository.visibility === "private" &&
    target &&
    !(await roomForPrivateRepository(db, target.id, checkLimit))
  ) {
    return moveFailure(TARGET_PRIVATE_LIMIT_MESSAGE);
  }

  // The target's storage limit governs the move like a push into it: the
  // repository's bytes count on top of what the target already stores
  if (target) {
    let fits: boolean;
    try {
      fits = await checkStorage(target.id, {
        id: repository.id,
        slug: repository.slug,
        storageKey: repository.storageKey,
        owner: { username: previousOwner },
      });
    } catch (error) {
      console.error(
        "[arbor] transfer storage check failed",
        describeError(error),
      );
      return moveFailure(
        "The move is temporarily unavailable, try again shortly",
      );
    }
    if (!fits) {
      return moveFailure(
        "The target workspace has reached its plan's storage limit",
      );
    }
  }

  const outcome = {
    rowId: repository.id,
    slug: repository.slug,
    ownerUsername: newOwner,
    organizationSlug: target?.slug ?? targetSlug ?? null,
    previousOwnerUsername: previousOwner,
    error: null,
  };

  if (dryRun || !target) return outcome;

  // Mirror missing memberships now, so the member's later git access resolves
  // the organizations without waiting for the next sign-in. Only from claims
  // the identity provider vouched for: an access token's claims were read
  // from this very mirror, so writing them back could re-create a membership
  // a removal deleted mid-request, stamped as session-confirmed. An existing
  // row is left to the session sync
  const confirmedAt = new Date().toISOString();
  const mirrored = claimsSource === "identity" ? memberships : [];
  for (const { organizationId, roles } of mirrored) {
    await confirmMembership(
      db,
      { userId: member.id, organizationId, roles, syncedAt: confirmedAt },
      { refresh: false },
    );
  }

  const ownerChanges = previousOwner !== newOwner;
  // Storage keyed on the repository's id is already where it stays
  const storageMoves = ownerChanges && repository.storageKey === null;
  if (
    storageMoves &&
    !(await relocate(previousOwner, repository.slug, newOwner))
  ) {
    return moveFailure("Failed to move the repository");
  }

  let revokedGrants: Awaited<ReturnType<typeof revokeProductGrantsOnMove>> = [];
  try {
    await db.transaction(async (tx) => {
      // An account deleted meanwhile takes nothing over (see `lockActiveUser`)
      if (!(await lockActiveUser(tx, member.id))) throw new MemberGone();

      // Count the target's private repositories and move under its lock, so
      // racing moves, creations, or make-privates cannot together pass the
      // plan. The workspace lock comes first and the repository's row lock
      // second, the order every path holding both takes them in, so they
      // cannot deadlock; the row lock keeps the visibility read here from
      // changing before the move writes
      await lockWorkspacePrivateRepositories(tx, target.id);
      const [current] = await tx
        .select({
          visibility: repositoryTable.visibility,
          storageKey: repositoryTable.storageKey,
        })
        .from(repositoryTable)
        .where(eq(repositoryTable.id, repository.id))
        .for("update");
      // Whether storage had to move was decided before the lock. Wrong now, it
      // would leave the storage at a path the new owner's row does not name
      if (current && current.storageKey !== repository.storageKey)
        throw new StorageKeyChanged();
      if (
        current?.visibility === "private" &&
        !(await roomForPrivateRepository(tx, target.id, checkLimit))
      ) {
        throw new TargetPrivateLimitReached();
      }

      await tx
        .update(repositoryTable)
        .set({
          ownerId: member.id,
          organizationId: target.id,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(repositoryTable.id, repository.id));

      // Product grants belong to the workspace that made them
      revokedGrants = await revokeProductGrantsOnMove(tx, repository.id);

      // The new path is a real repository now: no redirect may claim it
      if (ownerChanges) {
        await tx
          .delete(repositoryRedirectTable)
          .where(
            and(
              eq(repositoryRedirectTable.ownerUsername, newOwner),
              eq(repositoryRedirectTable.slug, repository.slug),
            ),
          );
      }
      // Keep the old path (owner and workspace) leading to this repository
      await tx
        .insert(repositoryRedirectTable)
        .values({
          ownerUsername: previousOwner,
          slug: repository.slug,
          organizationId: sourceOrganizationId,
          repositoryId: repository.id,
        })
        .onConflictDoUpdate({
          target: [
            repositoryRedirectTable.ownerUsername,
            repositoryRedirectTable.slug,
          ],
          set: {
            repositoryId: repository.id,
            organizationId: sourceOrganizationId,
          },
        });
    });
  } catch (error) {
    // Put storage back where the unchanged row says it is
    if (storageMoves) await relocate(newOwner, repository.slug, previousOwner);
    if (error instanceof TargetPrivateLimitReached) {
      return moveFailure(TARGET_PRIVATE_LIMIT_MESSAGE);
    }
    if (error instanceof MemberGone) return moveFailure("Unauthorized");
    if (error instanceof StorageKeyChanged) {
      return moveFailure(
        "The move is temporarily unavailable, try again shortly",
      );
    }
    console.error("[arbor] repository transfer failed", describeError(error));
    return moveFailure("Failed to move the repository");
  }

  emitProductGrantsRevokedOnMove(revokedGrants, {
    repositoryId: repository.id,
    sourceOrganizationId,
    movedById: member.id,
  });

  events
    .emit({
      type: "arbor.repository.transferred",
      data: {
        repositoryId: repository.id,
        slug: repository.slug,
        fromOrganizationId: sourceOrganizationId,
        toOrganizationId: target.id,
        ownerId: member.id,
      },
      organizationId: target.id,
      subject: repository.id,
    })
    .catch((err) =>
      console.warn("[arbor] Event emit failed", describeError(err)),
    );

  return outcome;
};

/**
 * Default storage check for a move: the target's stored bytes plus the
 * repository's, against the target plan's `max_storage_bytes` (the same limit
 * a push into the target is held to)
 */
export const targetStorageFits = async (
  db: typeof dbPool,
  organizationId: string,
  repository: StorageKeyRepository,
): Promise<boolean> => {
  const storage = await storageKeyFor(repository, db);
  // Unknown storage cannot be measured, so the move is refused, not guessed
  if (!storage) throw new Error("Repository has no storage path");

  const [stored, incoming] = await Promise.all([
    getOrganizationStorageBytes(organizationId, db),
    getRepositorySize(repository.id, storage),
  ]);

  return isWithinLimit(
    { organizationId },
    FEATURE_KEYS.MAX_STORAGE_BYTES,
    stored + incoming,
    billingBypassOrgIds,
  );
};
