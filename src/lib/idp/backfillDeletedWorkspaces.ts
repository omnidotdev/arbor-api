import { and, count, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";

import { organizationTable, repositoryTable } from "lib/db/schema";
import { deleteWorkspaceForOrganization } from "./deletion";
import { defaultStorageTaskDeps } from "./storageTasks";

import type { Database } from "./deletionTransaction";
import type { StorageTaskDeps } from "./storageTasks";

/**
 * Purge of the workspaces `organization.deleted` only soft-deleted, before it
 * deleted them outright. Run by `src/scripts/purgeDeletedOrganizations.ts`.
 *
 * Fails closed: a workspace is purged only when it was marked by that event
 * and the identity provider confirms the organization is gone. Anything else
 * is reported and left as it is, for a person to look at
 */

/** The reason the old `organization.deleted` handler stamped */
const LEGACY_DELETION_REASON = "IDP organization deleted";

/** What the identity provider says about an organization */
export type OrganizationPresence = "gone" | "exists" | "unknown";

/** Request timeout for one identity provider check */
const CHECK_TIMEOUT_MS = 5000;

/** The production identity provider; the backfill refuses any other */
export const PRODUCTION_IDENTITY_URL = "https://identity.omni.dev";

/** The body Gatekeeper answers for an organization it does not have */
const NOT_FOUND_ERROR = "Workspace not found";

/** A response body as JSON, or null when it is not */
const jsonBody = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

/**
 * Ask the identity provider whether an organization still exists. Fails
 * closed: gone only on a 404 carrying Gatekeeper's own "not found" body (a
 * wrong host or path answers 404 too), exists only on a 200 naming the same
 * organization, and anything else, an error or a timeout is unknown, never
 * taken as permission to delete
 */
export const checkOrganizationInIdp = async (
  idpOrganizationId: string,
  options: { baseUrl: string | undefined; fetch?: typeof fetch },
): Promise<OrganizationPresence> => {
  if (!options.baseUrl) return "unknown";
  const request = options.fetch ?? fetch;

  try {
    const response = await request(
      `${options.baseUrl}/api/organization/${encodeURIComponent(idpOrganizationId)}`,
      { method: "GET", signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) },
    );
    const body = (await jsonBody(response)) as {
      error?: unknown;
      id?: unknown;
    } | null;
    if (response.status === 404 && body?.error === NOT_FOUND_ERROR)
      return "gone";
    if (response.status === 200 && body?.id === idpOrganizationId)
      return "exists";
    return "unknown";
  } catch {
    return "unknown";
  }
};

/**
 * Why the backfill must not run against this identity provider, or null when
 * it may: only the production Gatekeeper decides what is gone
 */
export const identityProviderRefusal = (
  baseUrl: string | undefined,
): string | null => {
  if (!baseUrl) return "AUTH_BASE_URL is not set";
  if (baseUrl.replace(/\/+$/, "") !== PRODUCTION_IDENTITY_URL)
    return `AUTH_BASE_URL is not ${PRODUCTION_IDENTITY_URL}`;
  return null;
};

/** Live workspaces the probe asks the identity provider about */
const PROBE_SAMPLE_SIZE = 5;

/**
 * Check the identity provider answers as expected before trusting any "gone":
 * of a few live workspaces (the newest), at least one must come back as
 * existing. A sample rather than one, since any single live workspace may be
 * one the identity provider no longer has. Fails closed when there is no live
 * workspace to ask about
 */
export const probeIdentityProvider = async (
  db: Database,
  check: (idpOrganizationId: string) => Promise<OrganizationPresence>,
): Promise<boolean> => {
  const live = await db
    .select({ idpOrganizationId: organizationTable.idpOrganizationId })
    .from(organizationTable)
    .where(isNull(organizationTable.deletedAt))
    .orderBy(desc(organizationTable.createdAt))
    .limit(PROBE_SAMPLE_SIZE);
  for (const { idpOrganizationId } of live) {
    if ((await check(idpOrganizationId)) === "exists") return true;
  }
  return false;
};

/** A soft-deleted workspace and what is to be done with it */
export interface BackfillCandidate {
  idpOrganizationId: string;
  repositories: number;
  /** `purge` only when marked by the event and confirmed gone */
  action: "purge" | "skip";
  /** Why a workspace is skipped */
  reason?: "other_deletion_reason" | "exists_in_idp" | "idp_unknown";
}

/** Read the soft-deleted workspaces and decide, per workspace, what to do */
export const planBackfill = async (
  db: Database,
  check: (idpOrganizationId: string) => Promise<OrganizationPresence>,
): Promise<BackfillCandidate[]> => {
  const organizations = await db
    .select({
      id: organizationTable.id,
      idpOrganizationId: organizationTable.idpOrganizationId,
      deletionReason: organizationTable.deletionReason,
    })
    .from(organizationTable)
    .where(isNotNull(organizationTable.deletedAt))
    .orderBy(organizationTable.idpOrganizationId);
  if (organizations.length === 0) return [];

  const counts = await db
    .select({ organizationId: repositoryTable.organizationId, value: count() })
    .from(repositoryTable)
    .where(
      inArray(
        repositoryTable.organizationId,
        organizations.map(({ id }) => id),
      ),
    )
    .groupBy(repositoryTable.organizationId);
  const repositoriesOf = (id: string) =>
    counts.find(({ organizationId }) => organizationId === id)?.value ?? 0;

  const candidates: BackfillCandidate[] = [];
  for (const { id, idpOrganizationId, deletionReason } of organizations) {
    const repositories = repositoriesOf(id);
    if (deletionReason !== LEGACY_DELETION_REASON) {
      candidates.push({
        idpOrganizationId,
        repositories,
        action: "skip",
        reason: "other_deletion_reason",
      });
      continue;
    }

    const presence = await check(idpOrganizationId);
    candidates.push(
      presence === "gone"
        ? { idpOrganizationId, repositories, action: "purge" }
        : {
            idpOrganizationId,
            repositories,
            action: "skip",
            reason: presence === "exists" ? "exists_in_idp" : "idp_unknown",
          },
    );
  }
  return candidates;
};

/** What applying a plan did */
export interface BackfillResult {
  purged: number;
  repositoriesDeleted: number;
  storagePending: number;
}

/**
 * Purge the workspaces a plan marks `purge`. Each is checked again just
 * before, still soft-deleted for the event's reason, so a plan gone stale
 * between the dry run and the apply purges nothing it should not. Rows go at
 * once; their git storage and search documents are left as tasks for the
 * API's sweep (`storagePending`)
 */
export const applyBackfill = async (
  db: Database,
  plan: BackfillCandidate[],
  deps: StorageTaskDeps = defaultStorageTaskDeps,
): Promise<BackfillResult> => {
  const result: BackfillResult = {
    purged: 0,
    repositoriesDeleted: 0,
    storagePending: 0,
  };

  for (const { idpOrganizationId, action } of plan) {
    if (action !== "purge") continue;

    const [still] = await db
      .select({ id: organizationTable.id })
      .from(organizationTable)
      .where(
        and(
          eq(organizationTable.idpOrganizationId, idpOrganizationId),
          isNotNull(organizationTable.deletedAt),
          eq(organizationTable.deletionReason, LEGACY_DELETION_REASON),
        ),
      )
      .limit(1);
    if (!still) continue;

    // Records the storage and search work only: the API's own sweep runs it,
    // with the real storage and search configuration
    const deleted = await deleteWorkspaceForOrganization(
      db,
      idpOrganizationId,
      deps,
      { runStorageTasks: false },
    );
    result.purged += deleted.deleted > 0 ? 1 : 0;
    result.repositoriesDeleted += deleted.repositoriesDeleted;
    result.storagePending += deleted.storagePending;
  }

  return result;
};
