import { and, isNotNull, lt } from "drizzle-orm";

import { createPersonalAccessTokenRecord } from "lib/auth/personalAccessToken";
import { isServiceUserWith } from "lib/auth/serviceUsers";
import { dbPool } from "lib/db/db";
import { personalAccessTokenTable } from "lib/db/schema";
import {
  resolveRepositoryRedirect,
  resolveRepositorySummary,
} from "lib/git/gitAccess";
import describeError from "lib/logging/describeError";

import type { TokenScope } from "lib/auth/tokenScope";
import type { SelectUser } from "lib/db/schema";
import type { RepositorySummary } from "lib/git/gitAccess";

/**
 * Short-lived read tokens for one workspace repository, minted by a build
 * platform.
 *
 * Fractal builds and polls Arbor-hosted sources. Rather than hand every
 * project namespace one long-lived credential that reads whatever its
 * principal can see, the platform asks for a token per (repository,
 * workspace): read-only, confined to that one repository, bound to the
 * workspace whose project builds from it, and expiring within hours. The
 * binding is what lets it read a private repository, and it is re-checked on
 * every use (see `resolveUserFromPat`), so moving the repository to another
 * workspace revokes every token minted for it.
 *
 * Only a service user whose definition sets `mintsRepositoryReadTokens` may
 * mint, with its own unconfined token. That is a dedicated principal whose
 * token stays in the platform's control plane, never the shared clone
 * credential every project namespace holds. A minted token cannot mint another
 */

/** Bounds a requested lifetime is clamped to, in seconds */
export const READ_TOKEN_TTL_SECONDS = { min: 300, max: 21_600 } as const;

/** Longest accepted workspace id, well past any identity-provider id */
const MAX_ORGANIZATION_ID_LENGTH = 256;

/**
 * Why a mint was refused, matching the GraphQL `extensions.code` vocabulary.
 * A repository that does not exist and one the caller may not mint for (a
 * personal repository, a deleted workspace, another workspace) share
 * `NOT_FOUND`, so a refusal never tells the caller which repositories exist
 * or where they live
 */
export type RepositoryReadTokenErrorCode =
  | "UNAUTHENTICATED"
  | "BAD_USER_INPUT"
  | "NOT_FOUND";

interface RepositoryReadTokenError {
  code: RepositoryReadTokenErrorCode;
  /** Safe to return to the caller */
  message: string;
  /** The precise cause, for the server log only, never the response */
  reason: string;
}

export type MintRepositoryReadTokenResult =
  | { token: string; expiresAt: string; error: null }
  | { token: null; expiresAt: null; error: RepositoryReadTokenError };

/** The authenticated caller and the scope of the credential it presented */
export interface ReadTokenMinter {
  user: Pick<SelectUser, "id" | "identityProviderId">;
  scope: TokenScope;
}

export interface MintRepositoryReadTokenArgs {
  caller: ReadTokenMinter | null;
  /** Owner segment of the repository path, as in its clone URL */
  owner: string;
  /** Repository segment of the path; a trailing `.git` is ignored */
  repo: string;
  /** The workspace, as its identity-provider organization id */
  organizationId: unknown;
  /** Requested lifetime in seconds, clamped to `READ_TOKEN_TTL_SECONDS` */
  ttlSeconds: unknown;
  db?: typeof dbPool;
  /** Seam for tests; defaults to the repository the path serves */
  resolveRepository?: (
    owner: string,
    repo: string,
  ) => Promise<RepositorySummary | null>;
  /** Seam for tests; defaults to the shared token creation path */
  create?: typeof createPersonalAccessTokenRecord;
}

const refuse = (
  code: RepositoryReadTokenErrorCode,
  message: string,
  reason: string = message,
): MintRepositoryReadTokenResult => ({
  token: null,
  expiresAt: null,
  error: { code, message, reason },
});

/** The one refusal a caller sees for any repository it may not mint for */
const notFound = (reason: string) =>
  refuse("NOT_FOUND", "Repository not found", reason);

/**
 * A requested lifetime as whole seconds within bounds, or null when it is
 * missing or not a number. A numeric string is accepted; an out-of-range
 * number is clamped rather than refused
 */
export const clampReadTokenTtl = (value: unknown): number | null => {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\s*\d+(\.\d+)?\s*$/.test(value)
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(parsed)) return null;

  return Math.min(
    READ_TOKEN_TTL_SECONDS.max,
    Math.max(READ_TOKEN_TTL_SECONDS.min, Math.floor(parsed)),
  );
};

/**
 * The repository a path serves: the one living there, or the one that moved
 * away from it (old clone URLs keep working, as on the git transport)
 */
const resolveServedRepository = async (
  db: typeof dbPool,
  owner: string,
  repo: string,
): Promise<RepositorySummary | null> => {
  const moved = await resolveRepositoryRedirect(owner, repo, db);
  const path = moved ?? { owner, repo };
  return resolveRepositorySummary(path.owner, path.repo, db);
};

/**
 * Mint a read token for one workspace repository.
 *
 * Refuses, in order: a caller that is not a minting service user presenting
 * its own unconfined token (`UNAUTHENTICATED`), a missing workspace id or a
 * non-numeric lifetime (`BAD_USER_INPUT`), and a repository that does not
 * exist or is personal, in a deleted workspace, or in a workspace other than
 * `organizationId` (all `NOT_FOUND`, the precise cause in `reason`). Public
 * repositories are minted for under the same rules, so the caller never has
 * to know a repository's visibility. Only the token's hash is stored
 */
export const mintRepositoryReadToken = async ({
  caller,
  owner,
  repo,
  organizationId,
  ttlSeconds,
  db = dbPool,
  resolveRepository = (o, r) => resolveServedRepository(db, o, r),
  create = createPersonalAccessTokenRecord,
}: MintRepositoryReadTokenArgs): Promise<MintRepositoryReadTokenResult> => {
  // The minter's own token must be unconfined: a minted token (confined and
  // bound) or any other confined token never mints, so a leaked build token
  // cannot renew itself
  if (
    !caller ||
    !isServiceUserWith(caller.user, "mintsRepositoryReadTokens") ||
    caller.scope.repositories !== null ||
    caller.scope.boundOrganizationId
  ) {
    return refuse(
      "UNAUTHENTICATED",
      "Invalid service credentials",
      caller
        ? `user ${caller.user.id} may not mint with this token`
        : "no credentials",
    );
  }

  const workspaceId =
    typeof organizationId === "string" ? organizationId.trim() : "";
  if (!workspaceId || workspaceId.length > MAX_ORGANIZATION_ID_LENGTH) {
    return refuse("BAD_USER_INPUT", "organizationId is required");
  }

  const ttl = clampReadTokenTtl(ttlSeconds);
  if (ttl === null) {
    return refuse("BAD_USER_INPUT", "ttlSeconds must be a number of seconds");
  }

  const slug = repo.replace(/\.git$/, "");
  if (!owner || !slug) return notFound("empty repository path");

  const repository = await resolveRepository(owner, slug);
  if (!repository) return notFound("no repository at this path");

  const organizationRowId = repository.organizationId;
  if (!organizationRowId) return notFound("personal repository");

  const organization = await db.query.organizationTable.findFirst({
    where: (table, { eq: eqOp }) => eqOp(table.id, organizationRowId),
    columns: { idpOrganizationId: true, deletedAt: true },
  });
  if (!organization) return notFound("workspace row missing");
  if (organization.deletedAt) return notFound("workspace deleted");
  if (organization.idpOrganizationId !== workspaceId) {
    return notFound("repository is in another workspace");
  }

  const payload = await create({
    observer: { id: caller.user.id },
    name: `Build read: ${owner}/${slug}`,
    permission: "read",
    repositoryIds: [repository.id],
    expiresInSeconds: ttl,
    boundOrganizationId: organizationRowId,
    callerScope: caller.scope,
    db,
  });
  if (!payload.expiresAt) throw new Error("Minted token has no expiry");

  return {
    token: payload.token,
    expiresAt: new Date(payload.expiresAt).toISOString(),
    error: null,
  };
};

/**
 * Delete minted read tokens that have expired. An expired token is already
 * refused on use, so this only keeps the table from growing with every build.
 * User-created tokens are left alone, expired or not
 * @returns How many tokens were deleted
 */
export const sweepExpiredRepositoryReadTokens = async (
  db: Pick<typeof dbPool, "delete"> = dbPool,
  now: Date = new Date(),
): Promise<number> => {
  const deleted = await db
    .delete(personalAccessTokenTable)
    .where(
      and(
        isNotNull(personalAccessTokenTable.boundOrganizationId),
        lt(personalAccessTokenTable.expiresAt, now.toISOString()),
      ),
    )
    .returning({ id: personalAccessTokenTable.id });

  return deleted.length;
};

/** How often the expired-token sweep runs */
const SWEEP_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Run the expired read-token sweep now and then on an interval, in process.
 * Every replica runs it; the delete is idempotent. A failed pass is logged and
 * retried on the next tick, and the timer never holds the process open
 * @returns A function that stops the sweep
 */
export const startRepositoryReadTokenSweep = (
  sweep: () => Promise<number> = () => sweepExpiredRepositoryReadTokens(),
  intervalMs: number = SWEEP_INTERVAL_MS,
): (() => void) => {
  const run = () =>
    sweep()
      .then((count) => {
        if (count)
          console.info(`[ReadTokens] Swept ${count} expired read tokens`);
      })
      .catch((err) =>
        console.warn("[ReadTokens] Sweep failed:", describeError(err)),
      );

  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();

  return () => clearInterval(timer);
};
