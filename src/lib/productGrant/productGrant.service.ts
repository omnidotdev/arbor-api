import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";

import { resolveProductMember } from "lib/auth/memberToken";
import {
  administersRepository,
  loadRepositoryStanding,
  standingAdministers,
  toRepositoryOwnership,
} from "lib/auth/repositoryAuthority";
import {
  FIRST_PARTY_SERVICE_USERS,
  grantableProductFor,
} from "lib/auth/serviceUsers";
import {
  personalAccessTokenRepositoryTable,
  personalAccessTokenTable,
  productRepositoryGrantTable,
} from "lib/db/schema";
import describeError from "lib/logging/describeError";
import events from "lib/providers";

import type { RoleClaim } from "lib/auth/repositoryAuthority";
import type { ClaimsSource, ResolvedUser } from "lib/auth/resolveUserFromToken";
import type { ServiceUserDef } from "lib/auth/serviceUsers";
import type { TokenScope } from "lib/auth/tokenScope";
import type { dbPool } from "lib/db/db";
import type { SelectUser } from "lib/db/schema";

/**
 * Product repository grants: a first-party product working in an existing
 * workspace repository.
 *
 * A product (Halcyon, for one) asks, with a member's own token, to be let
 * into a repository. The member must belong to the repository's workspace and
 * administer the repository (its owner while a member, an owner or admin of
 * the workspace, or an admin collaborator), and the member token must have
 * been issued to the product (`memberTokenAudience`). The grant lets the
 * product read the repository and mint short-lived tokens confined to its own
 * refs there (see `grantAccess`). A repository administrator, or the product
 * itself, revokes it.
 *
 * Every refusal reads the same for a repository that does not exist and one
 * the member may not administer, so a product learns nothing about
 * repositories outside a member's reach
 */

type Db = typeof dbPool;

/** Emits a grant event; a seam for tests */
type Emit = (event: {
  type: string;
  data: Record<string, unknown>;
  organizationId: string;
  subject: string;
}) => Promise<unknown>;

const defaultEmit: Emit = (event) => events.emit(event);

/** A grant as the API returns it */
export interface ProductGrantPayload {
  rowId: string;
  repositoryId: string;
  /** The product's display name, e.g. "Halcyon" */
  productName: string;
  /** The product's service account handle, e.g. "halcyon" */
  productUsername: string;
  refPatterns: string[];
  landWhenChecksPass: boolean;
  grantedByUsername: string | null;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface ProductGrantResult {
  grant: ProductGrantPayload | null;
  error: string | null;
}

/** A repository a member could grant to the product */
interface EligibleRepository {
  rowId: string;
  name: string;
  slug: string;
  ownerUsername: string | null;
  visibility: string;
  defaultBranch: string;
  /** Whether the product holds an active grant on it */
  granted: boolean;
  landWhenChecksPass: boolean;
}

export interface EligibleRepositoriesResult {
  repositories: EligibleRepository[];
  error: string | null;
}

/** The calling product and the credential it presented */
interface ProductCaller {
  observer: Pick<SelectUser, "id" | "identityProviderId"> | null;
  scope: TokenScope | null | undefined;
}

/** Resolves the member behind a relayed token; a seam for tests */
type MemberResolver = (
  observer: { identityProviderId: string },
  token: string,
) => Promise<ResolvedUser | null>;

const defaultResolveMember: MemberResolver = (observer, token) =>
  resolveProductMember(observer, token);

interface MemberArgs extends ProductCaller {
  memberToken: string | null;
  db: Db;
  resolveMember?: MemberResolver;
}

const UNAUTHORIZED = "Unauthorized";
const NOT_FOUND = "Repository not found";

const failure = (error: string): ProductGrantResult => ({ grant: null, error });

/**
 * The product a caller is, when it presents its own unconfined credential.
 * A minted (confined or bound) token never manages grants, so a token handed
 * to one job cannot widen or renew itself
 */
export const productCallerOf = ({ observer, scope }: ProductCaller) => {
  const product = grantableProductFor(observer);
  if (!observer || !product) return null;
  if (!scope || scope.repositories !== null || scope.boundOrganizationId)
    return null;
  return { observer, product };
};

/** The product definition behind a service user id, for display */
const productByUserIdentity = (
  identityProviderId: string | null | undefined,
): ServiceUserDef | null =>
  FIRST_PARTY_SERVICE_USERS.find(
    (def) => def.identityProviderId === identityProviderId,
  ) ?? null;

/** Load a grant row with what the payload shows */
const loadGrantPayload = async (
  db: Db,
  grantId: string,
): Promise<ProductGrantPayload | null> => {
  const row = await db.query.productRepositoryGrantTable.findFirst({
    where: (table, { eq: eqOp }) => eqOp(table.id, grantId),
    with: {
      serviceUser: { columns: { identityProviderId: true, username: true } },
    },
  });
  if (!row) return null;

  const grantedBy = row.grantedById
    ? await db.query.userTable.findFirst({
        where: (table, { eq: eqOp }) => eqOp(table.id, row.grantedById!),
        columns: { username: true },
      })
    : null;
  const def = productByUserIdentity(row.serviceUser?.identityProviderId);

  return {
    rowId: row.id,
    repositoryId: row.repositoryId,
    productName: def?.name ?? row.serviceUser?.username ?? "Unknown product",
    productUsername: row.serviceUser?.username ?? "",
    refPatterns: row.refPatterns,
    landWhenChecksPass: row.landWhenChecksPass,
    grantedByUsername: grantedBy?.username ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revokedAt: row.revokedAt,
  };
};

/**
 * The repository with its workspace, when it lives in a live workspace the
 * member belongs to and the member administers it. Null otherwise
 */
const administeredWorkspaceRepository = async (
  db: Db,
  repositoryId: string,
  member: ResolvedUser,
) => {
  const repository = await db.query.repositoryTable.findFirst({
    where: (table, { eq: eqOp }) => eqOp(table.id, repositoryId),
    columns: { id: true, organizationId: true },
    with: {
      organization: { columns: { idpOrganizationId: true, deletedAt: true } },
    },
  });
  // Only a workspace repository: a personal one has no workspace to grant from
  if (
    !repository?.organizationId ||
    !repository.organization ||
    repository.organization.deletedAt
  )
    return null;

  const idpOrganizationId = repository.organization.idpOrganizationId;
  if (!member.organizations.some((org) => org.id === idpOrganizationId))
    return null;

  const standing = await loadRepositoryStanding(
    db,
    repository.id,
    member.user.id,
    member.organizations,
  );
  if (!standingAdministers(standing)) return null;

  return { id: repository.id, idpOrganizationId };
};

/** Resolve the product and the member, or the refusal */
const resolveProductAndMember = async (args: MemberArgs) => {
  const caller = productCallerOf(args);
  if (!caller) return { error: UNAUTHORIZED } as const;
  if (!args.memberToken)
    return { error: "A member token is required" } as const;

  const member = await (args.resolveMember ?? defaultResolveMember)(
    caller.observer,
    args.memberToken,
  );
  if (!member) return { error: UNAUTHORIZED } as const;

  return { ...caller, member, error: null } as const;
};

/**
 * Repositories in a workspace that a member administers, for the product to
 * offer, each marked with whether the product already holds a grant
 */
export const productEligibleRepositories = async (
  args: MemberArgs & { idpOrganizationId: string },
): Promise<EligibleRepositoriesResult> => {
  const resolved = await resolveProductAndMember(args);
  if (resolved.error !== null)
    return { repositories: [], error: resolved.error };
  const { observer, member } = resolved;

  if (!member.organizations.some((org) => org.id === args.idpOrganizationId))
    return { repositories: [], error: UNAUTHORIZED };

  const organization = await args.db.query.organizationTable.findFirst({
    where: (table, { eq: eqOp }) =>
      eqOp(table.idpOrganizationId, args.idpOrganizationId),
    columns: { id: true, idpOrganizationId: true, deletedAt: true },
  });
  if (!organization || organization.deletedAt)
    return { repositories: [], error: null };

  const repositories = await args.db.query.repositoryTable.findMany({
    where: (table, { eq: eqOp }) => eqOp(table.organizationId, organization.id),
    columns: {
      id: true,
      name: true,
      slug: true,
      ownerId: true,
      organizationId: true,
      visibility: true,
      defaultBranch: true,
    },
    with: {
      owner: { columns: { username: true } },
      collaborators: {
        where: (table, { eq: eqOp }) => eqOp(table.userId, member.user.id),
        columns: { permission: true },
      },
    },
    orderBy: (table, { asc }) => [asc(table.slug)],
  });

  const grants = await args.db.query.productRepositoryGrantTable.findMany({
    where: (table, { eq: eqOp, isNull: isNullOp, and: andOp }) =>
      andOp(eqOp(table.serviceUserId, observer.id), isNullOp(table.revokedAt)),
    columns: { repositoryId: true, landWhenChecksPass: true },
  });
  const grantByRepository = new Map(
    grants.map((grant) => [grant.repositoryId, grant]),
  );

  return {
    repositories: repositories
      .filter(
        (repository) =>
          administersRepository(
            toRepositoryOwnership({
              ...repository,
              organization: {
                idpOrganizationId: organization.idpOrganizationId,
              },
            }),
            member.user.id,
            member.organizations,
          ) || repository.collaborators[0]?.permission === "admin",
      )
      .map((repository) => {
        const grant = grantByRepository.get(repository.id);
        return {
          rowId: repository.id,
          name: repository.name,
          slug: repository.slug,
          ownerUsername: repository.owner?.username ?? null,
          visibility: repository.visibility,
          defaultBranch: repository.defaultBranch,
          granted: !!grant,
          landWhenChecksPass: grant?.landWhenChecksPass ?? false,
        };
      }),
    error: null,
  };
};

/**
 * Grant the calling product a repository, for a member who administers it.
 * Idempotent: an active grant is returned unchanged, and a revoked one is
 * reactivated with landing off and the product's current ref patterns
 */
export const grantRepositoryToProduct = async (
  args: MemberArgs & { repositoryId: string; emit?: Emit },
): Promise<ProductGrantResult> => {
  const resolved = await resolveProductAndMember(args);
  if (resolved.error !== null) return failure(resolved.error);
  const { observer, product, member } = resolved;
  const { db, repositoryId, emit = defaultEmit } = args;

  const repository = await administeredWorkspaceRepository(
    db,
    repositoryId,
    member,
  );
  if (!repository) return failure(NOT_FOUND);

  const existing = await db.query.productRepositoryGrantTable.findFirst({
    where: (table, { and: andOp, eq: eqOp }) =>
      andOp(
        eqOp(table.repositoryId, repository.id),
        eqOp(table.serviceUserId, observer.id),
      ),
    columns: { id: true, revokedAt: true },
  });
  if (existing && !existing.revokedAt)
    return { grant: await loadGrantPayload(db, existing.id), error: null };

  const now = new Date().toISOString();
  const refPatterns = product.productGrantRefPatterns ?? [];
  const [row] = await db
    .insert(productRepositoryGrantTable)
    .values({
      repositoryId: repository.id,
      serviceUserId: observer.id,
      grantedById: member.user.id,
      refPatterns,
    })
    .onConflictDoUpdate({
      target: [
        productRepositoryGrantTable.repositoryId,
        productRepositoryGrantTable.serviceUserId,
      ],
      set: {
        grantedById: member.user.id,
        refPatterns,
        landWhenChecksPass: false,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      // Only a revoked row is reactivated: one a concurrent grant already
      // reactivated is left as it is, and reports no new grant
      setWhere: isNotNull(productRepositoryGrantTable.revokedAt),
    })
    .returning({ id: productRepositoryGrantTable.id });

  const grantId =
    row?.id ??
    (
      await db.query.productRepositoryGrantTable.findFirst({
        where: (table, { and: andOp, eq: eqOp }) =>
          andOp(
            eqOp(table.repositoryId, repository.id),
            eqOp(table.serviceUserId, observer.id),
          ),
        columns: { id: true },
      })
    )?.id;
  if (!grantId) return failure("Failed to grant the repository");

  if (row) {
    emit({
      type: "arbor.product_grant.created",
      data: {
        grantId,
        repositoryId: repository.id,
        product: product.username,
        grantedById: member.user.id,
      },
      organizationId: repository.idpOrganizationId,
      subject: grantId,
    }).catch((err) =>
      console.warn("[arbor] Event emit failed", describeError(err)),
    );
  }

  return { grant: await loadGrantPayload(db, grantId), error: null };
};

interface SetLandingArgs {
  observer: Pick<SelectUser, "id" | "identityProviderId"> | null;
  scope: TokenScope | null | undefined;
  /** Where the caller's claims came from: `identity` for a signed-in session */
  claimsSource: ClaimsSource | null | undefined;
  organizations: RoleClaim[] | null | undefined;
  repositoryId: string;
  grantId: string;
  enabled: unknown;
  db: Db;
}

/**
 * Turn a product's landing (merging its own changes once every required check
 * passes) on or off. Only a repository administrator decides this, in person:
 * a signed-in session with its full authority, never a service user, a member
 * token relayed by the product, or a personal access token
 */
export const setProductGrantLanding = async ({
  observer,
  scope,
  claimsSource,
  organizations,
  repositoryId,
  grantId,
  enabled,
  db,
}: SetLandingArgs): Promise<ProductGrantResult> => {
  if (!observer || claimsSource !== "identity") return failure(UNAUTHORIZED);
  if (productByUserIdentity(observer.identityProviderId))
    return failure(UNAUTHORIZED);
  if (
    !scope ||
    scope.permission !== "write" ||
    scope.repositories !== null ||
    scope.boundOrganizationId
  )
    return failure(UNAUTHORIZED);
  if (typeof enabled !== "boolean") return failure("Invalid value");

  const standing = await loadRepositoryStanding(
    db,
    repositoryId,
    observer.id,
    organizations,
  );
  if (!standingAdministers(standing)) return failure(NOT_FOUND);

  const [row] = await db
    .update(productRepositoryGrantTable)
    .set({ landWhenChecksPass: enabled, updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(productRepositoryGrantTable.id, grantId),
        eq(productRepositoryGrantTable.repositoryId, repositoryId),
        isNull(productRepositoryGrantTable.revokedAt),
      ),
    )
    .returning({ id: productRepositoryGrantTable.id });
  if (!row) return failure("This repository is not connected");

  return { grant: await loadGrantPayload(db, row.id), error: null };
};

interface RevokeArgs extends ProductCaller {
  /** The caller's own organization claims (a repository administrator's) */
  organizations: RoleClaim[] | null | undefined;
  repositoryId: string;
  /** Which grant, for a repository administrator; a product revokes its own */
  grantId?: string | null;
  db: Db;
  emit?: Emit;
}

/**
 * Delete a product's live job tokens for one repository. They go with the
 * grant: inert without it, but nothing should outlive a revoke. A product's
 * own long-lived token has no expiry and is left alone
 */
export const deleteProductJobTokens = async (
  db: Pick<Db, "delete" | "select">,
  serviceUserId: string,
  repositoryId: string,
): Promise<void> => {
  await db.delete(personalAccessTokenTable).where(
    and(
      eq(personalAccessTokenTable.userId, serviceUserId),
      isNotNull(personalAccessTokenTable.expiresAt),
      inArray(
        personalAccessTokenTable.id,
        db
          .select({
            id: personalAccessTokenRepositoryTable.personalAccessTokenId,
          })
          .from(personalAccessTokenRepositoryTable)
          .where(
            eq(personalAccessTokenRepositoryTable.repositoryId, repositoryId),
          ),
      ),
    ),
  );
};

/**
 * Revoke a product's grant: the product revoking its own (no member token),
 * or a repository administrator revoking any product's grant on it.
 * Idempotent: an already revoked grant is returned as it is
 */
export const revokeProductRepositoryGrant = async ({
  observer,
  scope,
  organizations,
  repositoryId,
  grantId,
  db,
  emit = defaultEmit,
}: RevokeArgs): Promise<ProductGrantResult> => {
  if (!observer) return failure(UNAUTHORIZED);

  const caller = productCallerOf({ observer, scope });
  let grant: { id: string; revokedAt: string | null } | undefined;

  if (caller) {
    grant = await db.query.productRepositoryGrantTable.findFirst({
      where: (table, { and: andOp, eq: eqOp }) =>
        andOp(
          eqOp(table.repositoryId, repositoryId),
          eqOp(table.serviceUserId, observer.id),
        ),
      columns: { id: true, revokedAt: true },
    });
  } else {
    if (!grantId) return failure("A grant is required");
    const standing = await loadRepositoryStanding(
      db,
      repositoryId,
      observer.id,
      organizations,
    );
    if (!standingAdministers(standing)) return failure(NOT_FOUND);

    grant = await db.query.productRepositoryGrantTable.findFirst({
      where: (table, { and: andOp, eq: eqOp }) =>
        andOp(eqOp(table.id, grantId), eqOp(table.repositoryId, repositoryId)),
      columns: { id: true, revokedAt: true },
    });
  }
  if (!grant) return failure("This repository is not connected");
  if (grant.revokedAt)
    return { grant: await loadGrantPayload(db, grant.id), error: null };

  const [revoked] = await db
    .update(productRepositoryGrantTable)
    .set({
      revokedAt: new Date().toISOString(),
      landWhenChecksPass: false,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(productRepositoryGrantTable.id, grant.id),
        isNull(productRepositoryGrantTable.revokedAt),
      ),
    )
    .returning({
      id: productRepositoryGrantTable.id,
      serviceUserId: productRepositoryGrantTable.serviceUserId,
    });

  if (revoked) {
    await deleteProductJobTokens(db, revoked.serviceUserId, repositoryId);

    const repository = await db.query.repositoryTable.findFirst({
      where: (table, { eq: eqOp }) => eqOp(table.id, repositoryId),
      columns: { id: true },
      with: { organization: { columns: { idpOrganizationId: true } } },
    });
    const serviceUser = await db.query.userTable.findFirst({
      where: (table, { eq: eqOp }) => eqOp(table.id, revoked.serviceUserId),
      columns: { identityProviderId: true, username: true },
    });
    emit({
      type: "arbor.product_grant.revoked",
      data: {
        grantId: revoked.id,
        repositoryId,
        product:
          productByUserIdentity(serviceUser?.identityProviderId)?.username ??
          serviceUser?.username ??
          null,
        revokedById: observer.id,
      },
      organizationId:
        repository?.organization?.idpOrganizationId ?? repositoryId,
      subject: revoked.id,
    }).catch((err) =>
      console.warn("[arbor] Event emit failed", describeError(err)),
    );
  }

  return { grant: await loadGrantPayload(db, grant.id), error: null };
};

/**
 * The products holding an active grant on a repository, for a caller who
 * administers it (repository settings). Nothing for anyone else
 */
export const repositoryProductGrants = async ({
  observer,
  organizations,
  repositoryId,
  db,
}: {
  observer: Pick<SelectUser, "id"> | null;
  organizations: RoleClaim[] | null | undefined;
  repositoryId: string;
  db: Db;
}): Promise<ProductGrantPayload[]> => {
  if (!observer) return [];

  const standing = await loadRepositoryStanding(
    db,
    repositoryId,
    observer.id,
    organizations,
  );
  if (!standingAdministers(standing)) return [];

  const rows = await db.query.productRepositoryGrantTable.findMany({
    where: (table, { and: andOp, eq: eqOp, isNull: isNullOp }) =>
      andOp(eqOp(table.repositoryId, repositoryId), isNullOp(table.revokedAt)),
    columns: { id: true },
    orderBy: (table, { asc }) => [asc(table.createdAt)],
  });

  const grants = await Promise.all(
    rows.map((row) => loadGrantPayload(db, row.id)),
  );
  return grants.filter((grant): grant is ProductGrantPayload => !!grant);
};
