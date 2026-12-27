import { and, eq, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";

import { lockActiveUser } from "lib/auth/activeUser";
import { isServiceUser } from "lib/auth/serviceUsers";
import { workspaceDirectory } from "lib/authz/workspaceDirectory";
import { dbPool } from "lib/db/db";
import {
  organizationMemberTable,
  organizationTable,
  userTable,
} from "lib/db/schema";

import type { OrganizationClaim } from "@omnidotdev/providers";
import type {
  WorkspaceDirectory,
  WorkspaceRole,
} from "lib/authz/workspaceDirectory";

/**
 * Cached organization membership.
 *
 * Arbor learns organization membership only from IDP session claims, so a
 * personal access token, which carries none, could not act on organization
 * repositories at all: `canReadRepository` falls through owner and collaborator
 * to org membership, and that last path was always empty for a token.
 *
 * Membership is therefore mirrored into the database whenever a session token
 * is resolved, and read back when a token authenticates. Only identity-provider
 * claims grant a row: a session, or a member token on the workspace-repository
 * paths. A token's own requests check the rows it already has against the
 * workspace directory Gatekeeper keeps in Warden
 * (`refreshMembershipsFromDirectory`), which may drop or narrow them and, for a
 * while after the last session, keep them fresh, but never grants one. The
 * mirror is a cache, not a source of truth, so it is kept honest five ways:
 *
 * - every session sync replaces the user's rows with what the session claims,
 *   so a workspace the user has left drops out at their next sign-in
 * - every directory refresh (at most every 5 minutes per token user) drops a
 *   row the directory no longer confirms, so it drops out at their token's
 *   next use
 * - the identity provider's `member.removed` event deletes the row at once
 *   (`removeOrganizationMembership`, from the IDP webhook)
 * - the directory re-confirms a row only within
 *   `DIRECTORY_CONFIRMATION_WINDOW_MS` of its last session confirmation, so a
 *   directory entry left behind by a failed removal cannot keep it alive
 * - rows nobody has confirmed within `MEMBERSHIP_TTL_MS` are deleted
 *   (`sweepStaleMemberships`), so a member who left and never signs in again
 *   loses the workspace on every path, not only on token resolution
 *
 * Every read of the mirror (token claims, GraphQL visibility, row-level
 * security, entitlements) therefore sees only current members.
 */

/**
 * How long a mirrored membership is honored.
 *
 * The trade-off is revocation latency against how often a user must sign in to
 * keep a token working. Seven days keeps a removed member's token from lingering
 * indefinitely while not breaking tokens for anyone who logs in occasionally.
 */
export const MEMBERSHIP_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long after its last session confirmation the workspace directory may
 * still re-confirm a membership.
 *
 * The directory is not authoritative (a removal whose Warden delete failed
 * leaves the old entry behind), so it may extend a membership only so far: a
 * member who stops signing in keeps their workspaces through their tokens for
 * at most this window plus `MEMBERSHIP_TTL_MS` past their last session, and a
 * removed member whose stale entry lingers loses them by then too
 */
const DIRECTORY_CONFIRMATION_WINDOW_MS = MEMBERSHIP_TTL_MS;

/** A mirrored membership row joined to its organization */
export interface MembershipRow {
  roles: string[] | null;
  syncedAt: string | null;
  organization: {
    idpOrganizationId: string;
    name: string | null;
    slug: string | null;
  } | null;
}

/**
 * Whether a mirrored membership is recent enough to honor.
 *
 * Fails closed: a missing or unparseable timestamp is stale, so a row that
 * predates this mechanism never silently grants access.
 */
export const isMembershipFresh = (
  syncedAt: string | null,
  now: number,
): boolean => {
  if (!syncedAt) return false;

  const synced = Date.parse(syncedAt);
  if (Number.isNaN(synced)) return false;

  return now - synced <= MEMBERSHIP_TTL_MS;
};

/**
 * Rebuild the organization claims a token acts under from mirrored rows.
 *
 * Only `id` and `roles` are consulted by the access checks; the remaining
 * fields exist to satisfy the claim shape and are filled from whatever the
 * mirror captured.
 */
export const toOrganizationClaims = (
  rows: MembershipRow[],
  now: number,
): OrganizationClaim[] =>
  rows
    .filter((row) => row.organization && isMembershipFresh(row.syncedAt, now))
    .map((row) => ({
      // access checks compare against organization.idpOrganizationId
      id: row.organization?.idpOrganizationId ?? "",
      name: row.organization?.name ?? "",
      slug: row.organization?.slug ?? "",
      type: "team" as const,
      roles: row.roles ?? [],
      teams: [],
    }));

/**
 * Minimum interval between membership mirrors for a given user.
 *
 * `resolveUserFromToken` runs on every authenticated request, so mirroring
 * unconditionally would add database writes to the hot path. Throttling per
 * user keeps the mirror close enough to current while making the common request
 * cost nothing.
 */
export const SYNC_THROTTLE_MS = 5 * 60 * 1000;

/**
 * Whether this user's membership should be mirrored now.
 *
 * Throttling is per user rather than global so that one active user cannot
 * starve everyone else's mirror.
 */
export const shouldSync = (
  lastSyncedByUser: Map<string, number>,
  userId: string,
  now: number,
): boolean => {
  const last = lastSyncedByUser.get(userId);
  if (last === undefined) return true;

  return now - last >= SYNC_THROTTLE_MS;
};

/** Database surface needed to mirror memberships */
type MembershipSyncDb = Pick<
  typeof dbPool,
  "query" | "update" | "delete" | "transaction"
>;

/** Tracks the last mirror per user, so the hot path stays cheap */
const lastSyncedByUser = new Map<string, number>();

/**
 * Mirror a session's organization claims into the database.
 *
 * Only organizations Arbor already knows about are mirrored. An organization
 * row appears when it is created through Arbor, so skipping unknown ones avoids
 * accumulating rows for every unrelated organization a user happens to belong
 * to, and costs nothing: an organization with no Arbor presence owns no
 * repositories, so no access check can turn on it.
 *
 * The session's claims are the user's complete membership, so the user's rows
 * for any organization the session no longer claims are deleted: leaving a
 * workspace takes effect at the next sync. The prune touches only this user's
 * rows, and only rows last confirmed before this sync began: a membership
 * written while the sync runs (`createWorkspaceRepository` recording the
 * creator of a workspace's first repository, after the sync read which
 * organizations Arbor knows) is newer than anything the sync read, so it is
 * kept. `claims` is null when the session carried no organization claim at
 * all (as opposed to an empty one), which proves nothing about membership, so
 * nothing is pruned then.
 *
 * Idempotent, and best-effort by design. Authentication must not fail because
 * the mirror could not be written.
 */
export const syncOrganizationMemberships = async (
  userId: string,
  claims: OrganizationClaim[] | null,
  db: MembershipSyncDb,
  now: number = Date.now(),
): Promise<void> => {
  if (!shouldSync(lastSyncedByUser, userId, now)) return;
  lastSyncedByUser.set(userId, now);

  const syncedAt = new Date(now).toISOString();

  try {
    const known =
      claims && claims.length > 0
        ? await db.query.organizationTable.findMany({
            where: (table, { inArray: within }) =>
              within(
                table.idpOrganizationId,
                claims.map((claim) => claim.id),
              ),
            columns: { id: true, idpOrganizationId: true },
          })
        : [];

    if (claims) await pruneUnclaimedMemberships(db, userId, known, syncedAt);

    if (!claims || known.length === 0) return;

    const claimByIdpId = new Map(claims.map((claim) => [claim.id, claim]));

    for (const organization of known) {
      const claim = claimByIdpId.get(organization.idpOrganizationId);
      if (!claim) continue;

      // Refresh the cached fields the IDP owns
      await db
        .update(organizationTable)
        .set({
          name: claim.name,
          slug: claim.slug,
          isPersonal: claim.type === "personal",
        })
        .where(eq(organizationTable.id, organization.id));

      await confirmMembership(
        db,
        {
          userId,
          organizationId: organization.id,
          roles: claim.roles,
          syncedAt,
        },
        { refresh: true },
      );
    }
  } catch (err) {
    // Never block authentication on the mirror
    console.warn("[Auth] Organization membership sync failed:", err);
  }
};

/** A membership the identity provider's claims confirm */
interface ConfirmedMembership {
  userId: string;
  organizationId: string;
  roles: string[];
  /** When the claims confirmed it */
  syncedAt: string;
}

/**
 * Record a membership a session's claims confirm. With `refresh`, an existing
 * row takes the claims' roles and both confirmation times; without it, an
 * existing row is left to the session sync. Writes nothing for a deleted
 * account, whose token can still be in use while the deletion runs
 */
export const confirmMembership = (
  db: Pick<typeof dbPool, "transaction">,
  membership: ConfirmedMembership,
  { refresh }: { refresh: boolean },
): Promise<void> =>
  db.transaction(async (tx) => {
    if (!(await lockActiveUser(tx, membership.userId))) return;

    const insert = tx
      .insert(organizationMemberTable)
      .values({ ...membership, sessionConfirmedAt: membership.syncedAt });
    const target = [
      organizationMemberTable.userId,
      organizationMemberTable.organizationId,
    ];
    await (refresh
      ? insert.onConflictDoUpdate({
          target,
          set: {
            roles: membership.roles,
            syncedAt: membership.syncedAt,
            sessionConfirmedAt: membership.syncedAt,
          },
        })
      : insert.onConflictDoNothing({ target }));
  });

/** Tracks the last directory refresh per user, so the hot path stays cheap */
const lastRefreshedByUser = new Map<string, number>();

/** Workspace roles from lowest to highest */
const ROLE_RANK: Record<WorkspaceRole, number> = {
  member: 1,
  admin: 2,
  owner: 3,
};

/**
 * The roles a directory answer leaves on a mirrored membership. A lower role
 * than the row holds replaces it (a demotion counts at once); an equal or
 * higher one leaves the row as it is, since only the identity provider's
 * claims may raise a role
 */
export const rolesAfterDirectory = (
  current: string[],
  directoryRole: WorkspaceRole,
): string[] => {
  const held = Math.max(
    0,
    ...current.map((role) => ROLE_RANK[role as WorkspaceRole] ?? 0),
  );
  return ROLE_RANK[directoryRole] < held ? [directoryRole] : current;
};

/**
 * Check a token user's mirrored memberships against the workspace directory,
 * which Gatekeeper keeps in Warden.
 *
 * A token carries no claims, and its owner may not sign in for days, so this
 * is how a token's workspaces follow the directory between sessions. It works
 * only on rows the user already has, never adding one: the directory can lag a
 * removal (a Warden delete that exhausted its retries leaves the old entry),
 * so it may take a membership away or narrow it but never grant one. For each
 * row:
 *
 * - a workspace the directory no longer places the user in is dropped, so a
 *   departed member's token loses it at its next use, event or no event
 * - a lower role than the row holds replaces it; a higher one is ignored
 * - a row last confirmed from claims within `DIRECTORY_CONFIRMATION_WINDOW_MS`
 *   is re-confirmed (kept fresh); an older one is left to age out, so a
 *   stale directory entry cannot keep a membership alive indefinitely
 *
 * A row written since this refresh read it is left for the next one. At most
 * one refresh per user every `SYNC_THROTTLE_MS`; between refreshes the mirror
 * serves. Nothing is written unless the directory answers every check, so an
 * outage changes nothing and the existing rows (within their window) keep
 * serving. Without a directory (no Warden configured) this does nothing.
 * Never throws
 */
export const refreshMembershipsFromDirectory = async (
  user: { id: string; identityProviderId: string },
  db: Pick<typeof dbPool, "query" | "update" | "delete">,
  directory: WorkspaceDirectory | null,
  now: number = Date.now(),
): Promise<void> => {
  if (!directory) return;
  if (!shouldSync(lastRefreshedByUser, user.id, now)) return;
  lastRefreshedByUser.set(user.id, now);

  const refreshedAt = new Date(now).toISOString();
  const windowStart = now - DIRECTORY_CONFIRMATION_WINDOW_MS;

  try {
    const rows = await db.query.organizationMemberTable.findMany({
      where: (table, { eq: eqOp }) => eqOp(table.userId, user.id),
      columns: {
        id: true,
        roles: true,
        syncedAt: true,
        sessionConfirmedAt: true,
      },
      with: { organization: { columns: { idpOrganizationId: true } } },
    });
    if (rows.length === 0) return;

    const roles = await directory.rolesIn(
      user.identityProviderId,
      rows.map((row) => row.organization.idpOrganizationId),
    );

    for (const row of rows) {
      // Only the row as read here: one a session or another path wrote
      // meanwhile is newer than this answer
      const asRead = and(
        eq(organizationMemberTable.id, row.id),
        eq(organizationMemberTable.syncedAt, row.syncedAt),
      );

      const role = roles.get(row.organization.idpOrganizationId);
      if (!role) {
        await db.delete(organizationMemberTable).where(asRead);
        continue;
      }

      // A row from before session confirmations were recorded counts from
      // its last confirmation of any kind, pinned so it cannot move forward
      const anchor = row.sessionConfirmedAt ?? row.syncedAt;
      const reconfirm = Date.parse(anchor) >= windowStart;
      const nextRoles = rolesAfterDirectory(row.roles, role);

      if (!reconfirm && nextRoles === row.roles && row.sessionConfirmedAt) {
        continue;
      }

      await db
        .update(organizationMemberTable)
        .set({
          roles: nextRoles,
          sessionConfirmedAt: anchor,
          ...(reconfirm ? { syncedAt: refreshedAt } : {}),
        })
        .where(asRead);
    }
  } catch (err) {
    // Never block authentication on the mirror
    console.warn("[Auth] Workspace directory refresh failed:", err);
  }
};

/**
 * Refresh a token user's memberships from this deployment's directory. Token
 * resolution runs it in the background, so the request that starts it reads
 * the mirror as it was and the next request sees the result. A first-party
 * service user belongs to no workspace, so it is never looked up
 */
export const refreshTokenUserMemberships = async (user: {
  id: string;
  identityProviderId: string;
}): Promise<void> => {
  if (isServiceUser(user)) return;
  await refreshMembershipsFromDirectory(user, dbPool, workspaceDirectory);
};

/**
 * Delete the user's mirrored memberships of organizations outside `kept`, the
 * ones their session still claims, that were last confirmed before
 * `syncStartedAt`. Scoped to this one user; a row written after the sync began
 * is left for the next sync to judge
 */
const pruneUnclaimedMemberships = async (
  db: Pick<typeof dbPool, "delete">,
  userId: string,
  kept: Array<{ id: string }>,
  syncStartedAt: string,
): Promise<void> => {
  await db.delete(organizationMemberTable).where(
    and(
      eq(organizationMemberTable.userId, userId),
      or(
        lt(organizationMemberTable.syncedAt, syncStartedAt),
        isNull(organizationMemberTable.syncedAt),
      ),
      kept.length > 0
        ? notInArray(
            organizationMemberTable.organizationId,
            kept.map((organization) => organization.id),
          )
        : undefined,
    ),
  );
};

/**
 * Remove one user's membership of one organization from the mirror, both
 * identified by their identity-provider ids, when the identity provider
 * reports the member removed at `removedAt` (ISO 8601).
 *
 * Only a row last confirmed from claims before the removal goes: a membership
 * a session confirmed afterwards (the member was added back) outlives a
 * removal event
 * that arrives late, out of order, or again, since nothing that event
 * describes is newer than the row. Touches only that one pair; idempotent, so
 * a redelivered event deletes nothing. Returns the number of rows deleted
 */
export const removeOrganizationMembership = async (
  db: Pick<typeof dbPool, "delete" | "select">,
  {
    idpOrganizationId,
    identityProviderId,
    removedAt,
  }: {
    idpOrganizationId: string;
    identityProviderId: string;
    removedAt: string;
  },
): Promise<number> => {
  const removed = await db
    .delete(organizationMemberTable)
    .where(
      and(
        // Only claims prove a member was added back: a directory
        // re-confirmation after the removal (from an entry the removal failed
        // to delete) moves syncedAt but proves nothing
        sql`coalesce(${organizationMemberTable.sessionConfirmedAt}, ${organizationMemberTable.syncedAt}) < ${removedAt}`,
        inArray(
          organizationMemberTable.organizationId,
          db
            .select({ id: organizationTable.id })
            .from(organizationTable)
            .where(eq(organizationTable.idpOrganizationId, idpOrganizationId)),
        ),
        inArray(
          organizationMemberTable.userId,
          db
            .select({ id: userTable.id })
            .from(userTable)
            .where(eq(userTable.identityProviderId, identityProviderId)),
        ),
      ),
    )
    .returning({ id: organizationMemberTable.id });

  return removed.length;
};

/**
 * Remove every mirrored membership of one organization, for an organization
 * the identity provider deleted. Its repositories stop being visible to its
 * former members at once. Returns the number of rows deleted
 */
export const removeOrganizationMemberships = async (
  db: Pick<typeof dbPool, "delete">,
  organizationIds: string[],
): Promise<number> => {
  if (organizationIds.length === 0) return 0;

  const removed = await db
    .delete(organizationMemberTable)
    .where(inArray(organizationMemberTable.organizationId, organizationIds))
    .returning({ id: organizationMemberTable.id });

  return removed.length;
};

/**
 * Delete mirrored memberships nothing has confirmed within `MEMBERSHIP_TTL_MS`:
 * no session sync, and no directory refresh, which may re-confirm a row only
 * within `DIRECTORY_CONFIRMATION_WINDOW_MS` of its last session confirmation.
 * So a row is deleted at most `DIRECTORY_CONFIRMATION_WINDOW_MS` plus
 * `MEMBERSHIP_TTL_MS` (14 days) after its last session confirmation, and
 * `MEMBERSHIP_TTL_MS` after it where no directory is configured. Token
 * resolution already ignores such rows (`isMembershipFresh`); deleting them
 * makes every other reader of the mirror (GraphQL visibility, row-level
 * security, entitlements) agree. Each row goes on its own age alone, so a
 * current member, whose sessions keep their rows fresh, is never touched.
 * Returns the number of rows deleted
 */
export const sweepStaleMemberships = async (
  db: Pick<typeof dbPool, "delete"> = dbPool,
  now: number = Date.now(),
): Promise<number> => {
  const cutoff = new Date(now - MEMBERSHIP_TTL_MS).toISOString();

  const removed = await db
    .delete(organizationMemberTable)
    .where(
      or(
        lt(organizationMemberTable.syncedAt, cutoff),
        isNull(organizationMemberTable.syncedAt),
      ),
    )
    .returning({ id: organizationMemberTable.id });

  return removed.length;
};

/** How often stale memberships are swept */
const MEMBERSHIP_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Sweep stale memberships now and then hourly, in the background. Returns a
 * function that stops it. A failed sweep is logged and retried on the next
 * tick
 */
export const startStaleMembershipSweep = (
  sweep: () => Promise<number> = () => sweepStaleMemberships(),
  intervalMs: number = MEMBERSHIP_SWEEP_INTERVAL_MS,
): (() => void) => {
  const run = () =>
    sweep()
      .then((removed) => {
        if (removed > 0)
          console.info(`[Auth] Swept ${removed} stale memberships`);
      })
      .catch((err) => console.warn("[Auth] Membership sweep failed:", err));

  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();

  return () => clearInterval(timer);
};

/**
 * Read the organization claims a token acts under from the mirror.
 *
 * Returns an empty list on any failure, so a token falls back to owner and
 * collaborator access rather than gaining anything it should not have.
 */
export const readOrganizationClaims = async (
  userId: string,
  db: Pick<typeof dbPool, "query">,
  now: number = Date.now(),
): Promise<OrganizationClaim[]> => {
  try {
    const rows = await db.query.organizationMemberTable.findMany({
      where: (table, { eq: eqOp }) => eqOp(table.userId, userId),
      with: {
        organization: {
          columns: { idpOrganizationId: true, name: true, slug: true },
        },
      },
    });

    return toOrganizationClaims(rows as MembershipRow[], now);
  } catch (err) {
    console.warn("[Auth] Organization membership read failed:", err);
    return [];
  }
};
