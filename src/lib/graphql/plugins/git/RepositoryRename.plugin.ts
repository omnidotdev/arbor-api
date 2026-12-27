import { eq } from "drizzle-orm";
import { context, lambda, object } from "postgraphile/grafast";
import { extendSchema } from "postgraphile/utils";

import { repositoryTable, userTable } from "lib/db/schema";
import { repositoryService, storageKeyFor } from "lib/git";
import { isValidRepositorySlug } from "lib/git/pathSegments";
import { legacyStorageKey } from "lib/git/storageKey";
import { describeError } from "lib/idp/deletionTransaction";
import {
  NAME_UNAVAILABLE_MESSAGE,
  isAnothersFormerPath,
} from "lib/repository/formerPath";
import { payloadRepository } from "./payloadRepository";

import type { Transaction } from "lib/idp/deletionTransaction";
import type { ExecutableStep, FieldArgs } from "postgraphile/grafast";

/** Thrown to roll the rename back, with a message for the person renaming */
class RenameRefused extends Error {}

/** Plan that reads a property off a plain object step */
const prop =
  (key: string, fallback: unknown = null) =>
  ($obj: ExecutableStep) =>
    lambda($obj, (obj) => (obj as Record<string, unknown>)?.[key] ?? fallback);

/**
 * Custom renameRepository mutation plugin.
 *
 * Storage keyed on the repository's id never moves, so a rename is a row update.
 * Storage still at the legacy path is keyed by slug, so the generic
 * updateRepository mutation could change the slug in the database while leaving
 * the storage stranded at the old path. This mutation keeps the two in lockstep:
 * it updates the row and moves the storage as a single transactional operation.
 *
 * Ordering and rollback: the row is locked and updated first, then the storage
 * is moved, then the transaction commits. The unique (owner, slug) constraint is
 * the authoritative guard against a name collision, so updating first means the
 * most likely failure (another repository already owns newSlug) is rejected by
 * the database before storage is ever touched. A storage failure rolls the row
 * back. Where the storage is gets read under the lock, since a migration may
 * have moved it while this waited.
 *
 * The schema is built at boot with makeSchema, so plans close over
 * repositoryService and the Drizzle table directly without EXPORTABLE.
 */
const RepositoryRenamePlugin = extendSchema((build) => {
  return {
    typeDefs: /* GraphQL */ `
      """
      Input for renaming a repository.
      """
      input RenameRepositoryInput {
        """
        The repository row ID.
        """
        rowId: UUID!

        """
        The new slug (URL-friendly name). Moves the on-disk storage.
        """
        newSlug: String!

        """
        Optional new display name. The name is left unchanged when omitted.
        """
        newName: String
      }

      """
      Payload for renameRepository mutation.
      """
      type RenameRepositoryPayload {
        """
        The renamed repository.
        """
        repository: Repository

        """
        Error message if the rename failed.
        """
        error: String
      }

      extend type Mutation {
        """
        Rename a repository, moving its on-disk git storage to match the new
        slug so the database row and storage never diverge. Requires the
        repository owner or an admin collaborator.
        """
        renameRepository(input: RenameRepositoryInput!): RenameRepositoryPayload
      }
    `,

    objects: {
      RenameRepositoryPayload: {
        plans: {
          repository: payloadRepository(build),
          error: prop("error"),
        },
      },

      Mutation: {
        plans: {
          renameRepository(_$root: ExecutableStep, fieldArgs: FieldArgs) {
            const $input = fieldArgs.getRaw("input");
            const $db = context().get("db");
            const $observer = context().get("observer");

            return lambda(
              object({ input: $input, db: $db, observer: $observer }),
              async (args) => {
                const { input, db, observer } = args as {
                  input: {
                    rowId: string;
                    newSlug: string;
                    newName?: string | null;
                  };
                  db: any;
                  observer: { id: string } | null;
                };

                if (!observer) {
                  return { repository: null, error: "Unauthorized" };
                }

                const { rowId, newSlug, newName } = input;

                // Validate the slug at the boundary before it reaches the
                // filesystem
                if (!isValidRepositorySlug(newSlug)) {
                  return { repository: null, error: "Invalid slug" };
                }

                const repository = await db.query.repositoryTable.findFirst({
                  where: (table: any, { eq }: any) => eq(table.id, rowId),
                  with: { owner: true, organization: true },
                });

                if (!repository) {
                  return { repository: null, error: "Repository not found" };
                }

                const storage = await storageKeyFor(repository, db);

                if (!storage) {
                  return { repository: null, error: "Invalid owner" };
                }

                // Unchanged slug with no name change is a no-op success
                if (repository.slug === newSlug && !newName) {
                  return { repository, error: null };
                }

                // Enforce the unique (owner, slug) constraint up front so a
                // clean error is returned rather than a raw database violation.
                // Scope the check to the same owner the on-disk constraint uses
                // (organization for org repos, otherwise the owning user)
                if (repository.slug !== newSlug) {
                  const collision = await db.query.repositoryTable.findFirst({
                    where: (table: any, { and, eq, ne }: any) =>
                      and(
                        eq(table.slug, newSlug),
                        ne(table.id, rowId),
                        repository.organizationId
                          ? eq(table.organizationId, repository.organizationId)
                          : eq(table.ownerId, repository.ownerId),
                      ),
                  });

                  if (collision) {
                    return {
                      repository: null,
                      error: "A repository with that slug already exists",
                    };
                  }

                  if (
                    await isAnothersFormerPath(db, repository.ownerId, newSlug)
                  ) {
                    return {
                      repository: null,
                      error: NAME_UNAVAILABLE_MESSAGE,
                    };
                  }
                }

                let storageMoved: { owner: string; from: string } | null = null;

                try {
                  await db.transaction(async (tx: Transaction) => {
                    const [current] = await tx
                      .select({
                        slug: repositoryTable.slug,
                        ownerId: repositoryTable.ownerId,
                        storageKey: repositoryTable.storageKey,
                      })
                      .from(repositoryTable)
                      .where(eq(repositoryTable.id, rowId))
                      .for("update");
                    if (!current)
                      throw new RenameRefused("Repository not found");

                    try {
                      await tx
                        .update(repositoryTable)
                        .set({
                          slug: newSlug,
                          ...(newName ? { name: newName } : {}),
                          updatedAt: new Date().toISOString(),
                        })
                        .where(eq(repositoryTable.id, rowId));
                    } catch {
                      throw new RenameRefused(
                        "A repository with that slug already exists",
                      );
                    }

                    // Move storage that is still keyed by slug. Storage keyed
                    // on the repository's id, or a name-only change, moves
                    // nothing
                    if (current.slug === newSlug || current.storageKey !== null)
                      return;
                    const [owner] = await tx
                      .select({ username: userTable.username })
                      .from(userTable)
                      .where(eq(userTable.id, current.ownerId));
                    const from = legacyStorageKey(
                      owner?.username,
                      current.slug,
                    );
                    if (
                      !from ||
                      !(await repositoryService.rename(
                        from.owner,
                        from.name,
                        newSlug,
                      ))
                    )
                      throw new RenameRefused(
                        "Failed to rename repository storage",
                      );
                    storageMoved = { owner: from.owner, from: from.name };
                  });
                } catch (err) {
                  // Put storage back where the unchanged row says it is
                  const moved = storageMoved as {
                    owner: string;
                    from: string;
                  } | null;
                  if (moved)
                    await repositoryService.rename(
                      moved.owner,
                      newSlug,
                      moved.from,
                    );
                  if (err instanceof RenameRefused)
                    return { repository: null, error: err.message };
                  console.error(
                    "[arbor] repository rename failed",
                    describeError(err),
                  );
                  return {
                    repository: null,
                    error: "Failed to rename the repository",
                  };
                }

                const updated = await db.query.repositoryTable.findFirst({
                  where: (table: any, { eq }: any) => eq(table.id, rowId),
                  with: { owner: true, organization: true },
                });

                return { repository: updated ?? repository, error: null };
              },
            );
          },
        },
      },
    },
  };
});

export default RepositoryRenamePlugin;
