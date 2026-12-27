import describeError from "lib/logging/describeError";
import events from "lib/providers";

import type { dbPool } from "lib/db/db";

/**
 * `arbor.verification_check.reported`: a check was created or updated on a
 * change, so a consumer waiting to land the change (a connected product, say)
 * learns its verdict may have moved without polling. Carries ids and the
 * check's outcome only, never its summary or details link
 */

type Emit = (event: Parameters<typeof events.emit>[0]) => Promise<unknown>;

interface ReportedCheck {
  id: string;
  changeId: string;
  name: string;
  status: string;
  required: boolean;
  /** The commit the check ran against, when the reporter named one */
  commitSha: string | null;
}

interface CheckRepository {
  id: string;
  ownerId: string;
  organizationId: string | null;
}

/** The event for a reported check */
export const verificationCheckReportedEvent = (
  check: ReportedCheck,
  repository: CheckRepository,
) => ({
  type: "arbor.verification_check.reported",
  data: {
    checkId: check.id,
    changeId: check.changeId,
    repositoryId: repository.id,
    name: check.name,
    status: check.status,
    required: check.required,
    commitSha: check.commitSha,
  },
  organizationId: repository.organizationId || repository.ownerId,
  subject: check.changeId,
});

/**
 * Emit the event for a stored check, read back by id. Never throws: a missing
 * row or a failed emit is logged, never surfaced to the reporter
 */
export const emitVerificationCheckReported = async (
  db: Pick<typeof dbPool, "query">,
  checkId: string,
  emit: Emit = (event) => events.emit(event),
): Promise<void> => {
  try {
    const check = await db.query.verificationCheckTable.findFirst({
      where: (table, { eq }) => eq(table.id, checkId),
      columns: {
        id: true,
        changeId: true,
        name: true,
        status: true,
        required: true,
        commitSha: true,
      },
      with: {
        change: {
          columns: { id: true },
          with: {
            repository: {
              columns: { id: true, ownerId: true, organizationId: true },
            },
          },
        },
      },
    });
    const repository = check?.change?.repository;
    if (!check || !repository) return;

    await emit(verificationCheckReportedEvent(check, repository));
  } catch (err) {
    console.warn("[arbor] Event emit failed", describeError(err));
  }
};
