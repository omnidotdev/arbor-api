import { and, eq } from "drizzle-orm";

import {
  isPersonalAccessToken,
  resolveUserFromPat,
} from "lib/auth/personalAccessToken";
import { resolveUserFromToken } from "lib/auth/resolveUserFromToken";
import { scopeBindingAllowsRead } from "lib/auth/tokenScope";
import { resolveBetaAllowed } from "lib/beta/resolveBetaAllowed";
import { betaGateEnabled } from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import {
  repositoryRedirectTable,
  repositoryTable,
  userTable,
} from "lib/db/schema";
import {
  findActiveProductGrant,
  scopeWithinGrant,
} from "lib/productGrant/grantAccess";

import type { OrganizationClaim } from "@omnidotdev/providers";
import type { ClaimsSource, ResolvedUser } from "lib/auth/resolveUserFromToken";
import type { TokenScope } from "lib/auth/tokenScope";
import type { SelectUser } from "lib/db/schema";

/**
 * Smart-HTTP git access control.
 *
 * The git Smart-HTTP endpoints are mounted OUTSIDE the GraphQL pipeline, so
 * they cannot rely on the GraphQL authentication/authorization plugins. This
 * module mirrors those plugins' read/write rules:
 *
 * - Read: public repos are anonymous; private repos require owner, collaborator
 *   (any role), or membership in the owning organization
 *   (see Repository.plugin.ts / PullRequest.plugin.ts `hasReadAccess`).
 * - Write: never anonymous; requires owner, a collaborator with write/admin
 *   permission, or an org member with admin/owner role
 *   (see PullRequest.plugin.ts `hasWriteAccess` and
 *   RepositoryRelationship.plugin.ts `hasOrgAdminRole`).
 * - A workspace repository's recorded owner counts as its owner only while a
 *   member of the workspace (see `lib/auth/repositoryAuthority`).
 *
 * All checks FAIL CLOSED.
 */

/** Minimal repository fields needed for access decisions */
export interface RepositorySummary {
  id: string;
  visibility: "public" | "private";
  ownerId: string;
  organizationId: string | null;
}

/** A repository resolved from its path, with what its git storage is found by */
export interface LocatedRepository extends RepositorySummary {
  slug: string;
  /** Null while git storage is at `{owner}/{slug}` (see `storageKeyFor`) */
  storageKey: string | null;
  owner: { username: string };
}

/** Database surface required by this module */
type GitAccessDb = typeof dbPool;

/**
 * Request-scoped organization claims for an authenticated user.
 * `authenticateGitRequest` populates this so `canReadRepository` /
 * `canWriteRepository` can evaluate org membership without re-resolving
 * the token. Keyed by the user object identity.
 */
const userOrganizationsCache = new WeakMap<SelectUser, OrganizationClaim[]>();

/**
 * Indirection for the token resolver so tests can stub it at the module
 * boundary without a live IDP or database.
 */
type TokenResolver = (token: string) => Promise<ResolvedUser | null>;

let tokenResolver: TokenResolver = (token) => resolveUserFromToken(token);

let patResolver: TokenResolver = (token) => resolveUserFromPat(token, dbPool);

/**
 * Test-only override for the token resolver. Pass null to restore the default.
 * @internal
 */
export const __setResolveUserFromTokenForTests = (
  resolver: TokenResolver | null,
): void => {
  tokenResolver = resolver ?? ((token) => resolveUserFromToken(token));
};

/**
 * Test-only override for the PAT resolver. Pass null to restore the default.
 * @internal
 */
export const __setResolveUserFromPatForTests = (
  resolver: TokenResolver | null,
): void => {
  patResolver = resolver ?? ((token) => resolveUserFromPat(token, dbPool));
};

/**
 * Test-only helper to seed organization claims for a user object.
 * @internal
 */
export const __setOrganizationsForUser = (
  user: SelectUser,
  organizations: OrganizationClaim[],
): void => {
  userOrganizationsCache.set(user, organizations);
};

/**
 * Extract a raw access token from a request's Authorization header.
 *
 * Accepts either:
 * - `Authorization: Bearer <token>`
 * - `Authorization: Basic base64(username:<token>)` (git CLI sends the access
 *   token as the Basic-auth password regardless of username)
 */
const extractToken = (request: Request): string | null => {
  const header = request.headers.get("authorization");
  if (!header) return null;

  const [scheme, ...rest] = header.split(" ");
  const value = rest.join(" ").trim();
  if (!scheme || !value) return null;

  if (scheme.toLowerCase() === "bearer") {
    return value || null;
  }

  if (scheme.toLowerCase() === "basic") {
    let decoded: string;
    try {
      decoded = Buffer.from(value, "base64").toString("utf-8");
    } catch {
      return null;
    }
    // git CLI sends base64(username:password) where password is the token
    const separatorIndex = decoded.indexOf(":");
    if (separatorIndex === -1) return null;
    const password = decoded.slice(separatorIndex + 1);
    return password || null;
  }

  return null;
};

/**
 * An authenticated caller and the limits of the credential they presented.
 *
 * The scope travels with the user deliberately: a personal access token may be
 * narrower than its owner, so a caller that only looked at `user` would grant
 * the token its owner's full authority.
 */
export interface AuthenticatedGitCaller {
  user: SelectUser;
  scope: TokenScope;
  /**
   * Organizations the caller acts under. Present here as well as in the
   * internal cache because membership decisions (creating a repository inside
   * an organization, for instance) are made by callers outside this module.
   */
  organizations: OrganizationClaim[];
  /** Where `organizations` came from (see `ClaimsSource`) */
  claimsSource: ClaimsSource;
}

/**
 * Whether the closed-beta whitelist gate blocks this git caller.
 *
 * The Smart-HTTP endpoints sit outside the GraphQL pipeline, so the Envelop
 * beta gate does not cover them; this mirrors it for git. Uses the same
 * `resolveBetaAllowed` decision as the GraphQL gate (env whitelist, the
 * billing-bypass org escape hatch, then an approved application) so the two
 * cannot drift. Fail-closed: an anonymous caller (null) is never allowed while
 * the gate is active. Returns false when the gate is disabled, so git behaviour
 * is unchanged until rollout enables it.
 */
export const isGitCallerBetaBlocked = async (
  caller: AuthenticatedGitCaller | null,
): Promise<boolean> => {
  if (!betaGateEnabled) return false;

  const allowed = await resolveBetaAllowed({
    observer: caller?.user ?? null,
    organizations: caller?.organizations ?? [],
    db: dbPool,
  });

  return !allowed;
};

/**
 * Authenticate a Smart-HTTP git request from its Authorization header.
 *
 * @returns The caller and their credential's scope, or null when no/invalid
 *   credentials are present
 */
export const authenticateGitRequest = async (
  request: Request,
): Promise<AuthenticatedGitCaller | null> => {
  const token = extractToken(request);
  if (!token) return null;

  // A personal access token authenticates as its owning user; anything else is
  // treated as an IDP session access token (JWT via the userinfo endpoint)
  const resolved = isPersonalAccessToken(token)
    ? await patResolver(token)
    : await tokenResolver(token);
  if (!resolved) return null;

  userOrganizationsCache.set(resolved.user, resolved.organizations);

  return {
    user: resolved.user,
    scope: resolved.scope,
    organizations: resolved.organizations,
    claimsSource: resolved.claimsSource,
  };
};

/**
 * Look up the minimal repository summary for an owner-username + repo-slug.
 * @returns The summary, or null when the repository row does not exist
 */
export const resolveRepositorySummary = async (
  owner: string,
  repo: string,
  db: GitAccessDb = dbPool,
): Promise<LocatedRepository | null> => {
  const [repository] = await db
    .select({
      id: repositoryTable.id,
      visibility: repositoryTable.visibility,
      ownerId: repositoryTable.ownerId,
      organizationId: repositoryTable.organizationId,
      slug: repositoryTable.slug,
      storageKey: repositoryTable.storageKey,
      owner: { username: userTable.username },
    })
    .from(repositoryTable)
    .innerJoin(userTable, eq(repositoryTable.ownerId, userTable.id))
    .where(and(eq(userTable.username, owner), eq(repositoryTable.slug, repo)))
    .limit(1);

  return repository ?? null;
};

/**
 * Where a repository that moved away from `owner/repo` lives now, as its
 * current `{ owner, repo }` path, or null when nothing moved away from it. A
 * repository that actually lives at `owner/repo` always wins, so a redirect
 * never shadows a real repository (see `repositoryRedirect.table`)
 */
export const resolveRepositoryRedirect = async (
  owner: string,
  repo: string,
  db: GitAccessDb = dbPool,
): Promise<{ owner: string; repo: string } | null> => {
  const [moved] = await db
    .select({ owner: userTable.username, repo: repositoryTable.slug })
    .from(repositoryRedirectTable)
    .innerJoin(
      repositoryTable,
      eq(repositoryRedirectTable.repositoryId, repositoryTable.id),
    )
    .innerJoin(userTable, eq(repositoryTable.ownerId, userTable.id))
    .where(
      and(
        eq(repositoryRedirectTable.ownerUsername, owner),
        eq(repositoryRedirectTable.slug, repo),
      ),
    )
    .limit(1);
  if (!moved?.owner) return null;

  // A real repository at the old path wins over the redirect
  if (await resolveRepositorySummary(owner, repo, db)) return null;

  return { owner: moved.owner, repo: moved.repo };
};

/** Fetch the caller's collaborator row for a repository, if any */
const findCollaborator = async (
  db: GitAccessDb,
  repositoryId: string,
  userId: string,
) => {
  const repository = await db.query.repositoryTable.findFirst({
    where: (table, { eq: eqOp }) => eqOp(table.id, repositoryId),
    with: {
      collaborators: {
        where: (table, { eq: eqOp }) => eqOp(table.userId, userId),
      },
    },
  });

  return repository?.collaborators[0] ?? null;
};

/** Whether the caller is a member of the repository's owning organization */
const isOrganizationMember = async (
  db: GitAccessDb,
  organizationId: string,
  organizations: OrganizationClaim[],
): Promise<boolean> => {
  const organization = await db.query.organizationTable.findFirst({
    where: (table, { eq: eqOp }) => eqOp(table.id, organizationId),
  });

  if (!organization) return false;

  return organizations.some((org) => org.id === organization.idpOrganizationId);
};

/**
 * Whether the caller has admin/owner role in the repository's owning org.
 * Mirrors RepositoryRelationship.plugin.ts:hasOrgAdminRole.
 */
const hasOrganizationWriteRole = async (
  db: GitAccessDb,
  organizationId: string,
  organizations: OrganizationClaim[],
): Promise<boolean> => {
  const organization = await db.query.organizationTable.findFirst({
    where: (table, { eq: eqOp }) => eqOp(table.id, organizationId),
  });

  if (!organization) return false;

  const org = organizations.find(
    (o) => o.id === organization.idpOrganizationId,
  );
  if (!org) return false;

  return org.roles.includes("admin") || org.roles.includes("owner");
};

/**
 * Whether a user (or anonymous caller) may READ a repository.
 *
 * Public repos are world-readable. Private repos require owner (of a personal
 * repository), collaborator (any role), or membership in the owning
 * organization, or a workspace-bound
 * read token for that repository (`scope`, see `scopeBindingAllowsRead`).
 * Fails closed.
 */
export const canReadRepository = async (
  user: SelectUser | null,
  repo: RepositorySummary,
  db: GitAccessDb = dbPool,
  scope: TokenScope | null = null,
): Promise<boolean> => {
  // Public repos are readable by anyone, including anonymous callers
  if (repo.visibility === "public") return true;

  if (!user) return false;

  // A token minted for this repository's workspace reads it on its own
  // authority, checked against where the repository lives now
  if (scopeBindingAllowsRead(scope, repo)) return true;

  // The owner of a personal repository reads it. A workspace repository's
  // recorded owner reads it as a member of the workspace, below, and not
  // once they have left it
  if (repo.ownerId === user.id && !repo.organizationId) return true;

  // Collaborators (any permission) have read access
  const collaborator = await findCollaborator(db, repo.id, user.id);
  if (collaborator) return true;

  // A product reads a repository it holds an active grant on
  if (await findActiveProductGrant(db, repo.id, user.id)) return true;

  // Organization members have read access to org repos
  if (repo.organizationId) {
    const organizations = userOrganizationsCache.get(user) ?? [];
    if (await isOrganizationMember(db, repo.organizationId, organizations))
      return true;
  }

  return false;
};

/**
 * Whether a user may WRITE (push) to a repository.
 *
 * Never anonymous. Requires owner (for a workspace repository, while still a
 * member of the workspace), a collaborator with write/admin permission, an
 * org member with admin/owner role, or a product holding an active grant on
 * the repository, presenting a token confined to it within the grant's refs
 * (`scope`, see `scopeWithinGrant`). Fails closed.
 */
export const canWriteRepository = async (
  user: SelectUser | null,
  repo: RepositorySummary,
  db: GitAccessDb = dbPool,
  scope: TokenScope | null = null,
): Promise<boolean> => {
  if (!user) return false;

  // The owner of a personal repository writes to it, and so does a workspace
  // repository's recorded owner while still a member of the workspace
  if (repo.ownerId === user.id) {
    if (!repo.organizationId) return true;
    const organizations = userOrganizationsCache.get(user) ?? [];
    if (await isOrganizationMember(db, repo.organizationId, organizations))
      return true;
  }

  // Collaborators with write or admin permission have write access
  const collaborator = await findCollaborator(db, repo.id, user.id);
  if (
    collaborator?.permission === "write" ||
    collaborator?.permission === "admin"
  ) {
    return true;
  }

  // Organization admins/owners have write access to org repos
  if (repo.organizationId) {
    const organizations = userOrganizationsCache.get(user) ?? [];
    if (await hasOrganizationWriteRole(db, repo.organizationId, organizations))
      return true;
  }

  // A product writes through its grant only with a token minted for it
  if (scope && scope.repositories !== null) {
    const grant = await findActiveProductGrant(db, repo.id, user.id);
    if (grant && scopeWithinGrant(scope, repo.id, grant)) return true;
  }

  return false;
};
