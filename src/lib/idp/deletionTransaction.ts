import { sql } from "drizzle-orm";

import describe from "lib/logging/describeError";

import type { dbPool } from "lib/db/db";

export type Database = typeof dbPool;
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Transaction attempts when Postgres aborts one to break a deadlock */
const MAX_TRANSACTION_ATTEMPTS = 3;

/** Postgres error code of a database error, possibly wrapped by Drizzle */
const errorCode = (err: unknown): string | undefined => {
  const error = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = error?.code ?? error?.cause?.code;
  return typeof code === "string" ? code : undefined;
};

/**
 * What a structured log line says of an error, with the database's code as a
 * field of its own
 * @see describe
 */
export const describeError = (err: unknown) => ({
  error: describe(err),
  code: errorCode(err),
});

/**
 * Run deletion work in a transaction that cannot silently miss rows.
 *
 * Arbor's tables have row-level security enabled, and today only the table
 * owner (which the internal pool connects as) bypasses it, since no table is
 * set to FORCE. A delete run as a constrained role, or after a table is
 * forced, would match only the rows its policies show and report success.
 * `row_security = off` makes Postgres raise instead whenever a policy would
 * apply, so that case fails loudly and the delivery is retried, rather than
 * leaving data behind.
 *
 * A deadlock against a concurrent deletion is retried here; the work is
 * idempotent
 */
export const inDeletionTransaction = async <T>(
  db: Database,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(
        async (tx) => {
          await tx.execute(sql`set local row_security = off`);
          return work(tx);
        },
        // The deletion record's lock needs it, whatever the database default
        { isolationLevel: "read committed" },
      );
    } catch (err) {
      const code = errorCode(err);
      const retryable = code === "40P01" || code === "40001";
      if (!retryable || attempt >= MAX_TRANSACTION_ATTEMPTS) throw err;
    }
  }
};
