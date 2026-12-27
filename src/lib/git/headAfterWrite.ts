import { gitService } from "./git.service";
import { ID_STORAGE_OWNER } from "./pathSegments";
import { storageKeyFor } from "./storageKey";

import type { dbPool } from "lib/db/db";
import type { StorageKey } from "./storageKey";

/** How often, and how long apart, a moving repository is looked up again */
const LOOKUPS = 5;
const LOOKUP_INTERVAL_MS = 200;

/**
 * The commit HEAD names right after a push or commit, for the event that
 * triggers deploys.
 *
 * Storage still at its owner path moves to its id once
 * (`lib/repository/migrateStorage`), waiting for the write that is running. So
 * it may move right after that write, before HEAD is read. Then its new place
 * is looked up, which is recorded moments later. Storage already under its id
 * never moves, so it is read once
 */
export const headAfterWrite = async (
  repositoryId: string,
  storage: StorageKey,
  db: Pick<typeof dbPool, "query">,
  getHead: (
    owner: string,
    name: string,
  ) => Promise<string | null> = gitService.getHead,
  intervalMs: number = LOOKUP_INTERVAL_MS,
): Promise<string | null> => {
  const read = ({ owner, name }: StorageKey) =>
    getHead(owner, name).catch(() => null);

  const head = await read(storage);
  if (head || storage.owner === ID_STORAGE_OWNER) return head;

  for (let lookup = 0; lookup < LOOKUPS; lookup++) {
    await Bun.sleep(intervalMs);
    const repository = await db.query.repositoryTable
      .findFirst({
        where: (table, { eq }) => eq(table.id, repositoryId),
        with: { owner: { columns: { username: true } } },
      })
      .catch(() => undefined);
    if (!repository?.storageKey) continue;
    const moved = await storageKeyFor(repository, db);
    return moved ? read(moved) : null;
  }

  return null;
};
