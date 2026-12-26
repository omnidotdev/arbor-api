import { and, count, eq, inArray, isNotNull } from "drizzle-orm";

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

/**
 * Ask the identity provider whether an organization still exists. Only a 404
 * counts as gone: any other answer, an error or a timeout is unknown, never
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
    if (response.status === 404) return "gone";
    if (response.ok) return "exists";
    return "unknown";
  } catch {
    return "unknown";
  }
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
 * between the dry run and the apply purges nothing it should not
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

    const deleted = await deleteWorkspaceForOrganization(
      db,
      idpOrganizationId,
      deps,
    );
    result.purged += deleted.deleted > 0 ? 1 : 0;
    result.repositoriesDeleted += deleted.repositoriesDeleted;
    result.storagePending += deleted.storagePending;
  }

  return result;
};
