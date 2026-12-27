import { eq } from "drizzle-orm";

import { checkPermission } from "lib/authz";
import { organizationTable } from "lib/db/schema";
import describeError from "lib/logging/describeError";

/**
 * Who may change an organization through the GraphQL API.
 *
 * Updating an organization takes an admin of its workspace. Nobody deletes one
 * here: that follows the identity provider (lib/idp/deletion). Warden decides: Gatekeeper writes every workspace role there as an
 * owner, admin, or member tuple on `organization:<identity-provider id>`, and
 * an owner also holds admin. Only when Warden is not configured (local
 * development; a deployed Arbor refuses to boot without it) do the caller's
 * session claims decide instead.
 *
 * Every refusal looks the same, whether the organization is missing, deleted,
 * or forbidden, so a refusal never reveals that another workspace exists
 */

/** The organization a decision needs, null when no row has the id */
interface OrganizationRecord {
  idpOrganizationId: string;
  deletedAt: Date | null;
}

/**
 * The subset of the db this decision reads. Structurally typed so the concrete
 * drizzle db is assignable and the decision stays unit testable with a fake
 */
interface OrganizationChangeDb {
  query: {
    organizationTable: {
      // method shorthand + loose config so the concrete drizzle db (generic
      // findFirst with a strongly typed where clause) is assignable
      findFirst(config?: any): PromiseLike<OrganizationRecord | undefined>;
    };
  };
}

interface MayChangeOrganizationArgs {
  db: OrganizationChangeDb;
  /** The caller, as the authentication plugin resolved them */
  observer: { identityProviderId?: string | null } | null | undefined;
  /** The caller's workspace claims, read only when Warden is not configured */
  organizations: ReadonlyArray<{ id: string; roles: string[] }>;
  /** Arbor's row id for the organization */
  organizationId: string;
  /** Request-scoped Warden answers */
  authzCache?: Map<string, boolean>;
  /** Injectable Warden check, defaults to the configured one */
  check?: typeof checkPermission;
}

/** The Warden relation an update requires */
const REQUIRED_RELATION = "admin";

/** The claim roles that satisfy it when Warden is not configured */
const CLAIM_ROLES: readonly string[] = ["owner", "admin"];

/**
 * Whether the caller may update an organization.
 *
 * Asks Warden about the caller's identity-provider id (the Gatekeeper `sub`).
 * A Warden failure refuses (fail closed) and is logged server-side only
 */
export const mayChangeOrganization = async ({
  db,
  observer,
  organizations,
  organizationId,
  authzCache,
  check = checkPermission,
}: MayChangeOrganizationArgs): Promise<boolean> => {
  const subjectId = observer?.identityProviderId;
  if (!subjectId || !organizationId) return false;

  const organization = await db.query.organizationTable.findFirst({
    where: eq(organizationTable.id, organizationId),
    columns: { idpOrganizationId: true, deletedAt: true },
  });

  // A deleted organization is gone for the API: deletion is driven by the
  // identity provider and is not undone here
  if (!organization || organization.deletedAt) return false;

  let allowed: boolean | null;
  try {
    allowed = await check(
      subjectId,
      "organization",
      organization.idpOrganizationId,
      REQUIRED_RELATION,
      authzCache,
    );
  } catch (error) {
    console.error("[authz] workspace role check failed", {
      error: describeError(error),
    });
    return false;
  }

  if (allowed !== null) return allowed;

  const roles =
    organizations.find((org) => org.id === organization.idpOrganizationId)
      ?.roles ?? [];

  return roles.some((role) => CLAIM_ROLES.includes(role));
};
