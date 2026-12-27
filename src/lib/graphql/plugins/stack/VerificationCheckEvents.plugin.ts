import { EXPORTABLE } from "graphile-export";
import { context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import { emitVerificationCheckReported } from "lib/stack/verificationCheckEvents";

import type { dbPool } from "lib/db/db";
import type { ObjectStep } from "postgraphile/grafast";
import type { PlanWrapperFn } from "postgraphile/utils";

/**
 * Emit `arbor.verification_check.reported` after a check is created or
 * updated over GraphQL, as the `report_verification_check` MCP tool does.
 *
 * The side effect depends on the written row's id, so it runs only after the
 * write (and its authorization guard) succeeded, and reads the row back so the
 * event carries what was stored
 */
const emitAfterWrite = (): PlanWrapperFn =>
  EXPORTABLE(
    (context, sideEffect, emitVerificationCheckReported): PlanWrapperFn =>
      (plan) => {
        const $payload = plan() as ObjectStep<{ result: any }>;
        const $row = $payload.getStepForKey("result") as any;
        const $db = context().get("db");

        sideEffect([$row.get("id"), $db], async ([id, db]) => {
          if (typeof id === "string")
            await emitVerificationCheckReported(db as typeof dbPool, id);
        });

        return $payload;
      },
    [context, sideEffect, emitVerificationCheckReported],
  );

const VerificationCheckEventsPlugin = wrapPlans({
  Mutation: {
    createVerificationCheck: emitAfterWrite(),
    updateVerificationCheck: emitAfterWrite(),
  },
});

export default VerificationCheckEventsPlugin;
