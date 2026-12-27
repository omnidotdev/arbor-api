import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { eq } from "drizzle-orm";

import * as schema from "lib/db/schema";
import {
  availableBackends,
  startGitStorageHarness,
} from "./gitStorage.harness";

import type { GitStorageHarness, TestUser } from "./gitStorage.harness";

/**
 * Clone URLs against real storage: a repository stored at the legacy
 * `{owner}/{slug}` path and one stored under its id answer the same URLs, for
 * clone, fetch and push, before and after a rename and a transfer.
 *
 * Boots the API over the throwaway Postgres at `GIT_STORAGE_TEST_DATABASE_URL`
 * (skipped when unset). Runs against the local volume, and against a real
 * arbor-git as well when `ARBOR_GIT_BIN` names its binary
 */
const DATABASE_URL = process.env.GIT_STORAGE_TEST_DATABASE_URL;

const RENAME = /* GraphQL */ `
  mutation ($input: RenameRepositoryInput!) {
    renameRepository(input: $input) {
      error
    }
  }
`;

const TRANSFER = /* GraphQL */ `
  mutation ($input: TransferRepositoryInput!) {
    transferRepository(input: $input) {
      error
      ownerUsername
    }
  }
`;

const READ = /* GraphQL */ `
  query ($slug: String!) {
    repositories(filter: { slug: { equalTo: $slug } }) {
      nodes {
        defaultBranchRef {
          target {
            oid
          }
        }
        refs(refPrefix: "refs/heads/") {
          totalCount
        }
      }
    }
  }
`;

const DELETE = /* GraphQL */ `
  mutation ($rowId: UUID!) {
    deleteRepository(input: { rowId: $rowId }) {
      clientMutationId
    }
  }
`;

for (const backend of DATABASE_URL ? availableBackends() : []) {
  describe(`git storage on ${backend}`, () => {
    let h: GitStorageHarness;
    let owner: TestUser;
    let teammate: TestUser;

    beforeAll(async () => {
      h = await startGitStorageHarness({
        databaseUrl: DATABASE_URL as string,
        backend,
      });
      owner = await h.createUser();
      teammate = await h.createUser();
    }, 90_000);

    afterAll(async () => {
      await h?.stop();
    });

    /** Where a repository's storage must be, given how it is stored */
    const storageAt = (
      repository: { id: string },
      keyed: boolean,
      username: string,
      slug: string,
    ) => (keyed ? h.idPath(repository.id) : h.legacyPath(username, slug));

    for (const keyed of [false, true])
      for (const visibility of ["public", "private"] as const) {
        const kind = `${visibility} ${keyed ? "id-keyed" : "legacy"} repository`;

        test(`a ${kind} clones, pushes and fetches by its URL`, async () => {
          const repository = await h.createRepository({
            owner,
            visibility,
            keyed,
          });
          const path = `${owner.username}/${repository.slug}`;

          const sha = h.roundTrip(path, owner);
          expect(
            h.headOf(
              storageAt(repository, keyed, owner.username, repository.slug),
            ),
          ).toBe(sha);

          // Anonymous reads follow visibility, whatever the storage key
          const anonymous = h.git(["ls-remote", h.cloneUrl(path)]);
          expect(anonymous.ok).toBe(visibility === "public");

          // The API reads the same storage
          const read = await h.graphql(owner, READ, { slug: repository.slug });
          expect(read.repositories.nodes).toEqual([
            {
              defaultBranchRef: { target: { oid: sha } },
              refs: { totalCount: 1 },
            },
          ]);
        });

        test(`a ${kind} keeps working after a rename`, async () => {
          const repository = await h.createRepository({
            owner,
            visibility,
            keyed,
          });
          const before = h.roundTrip(
            `${owner.username}/${repository.slug}`,
            owner,
          );
          const newSlug = `${repository.slug}-renamed`;

          const { renameRepository } = await h.graphql(owner, RENAME, {
            input: { rowId: repository.id, newSlug },
          });
          expect(renameRepository).toEqual({ error: null });

          const at = storageAt(repository, keyed, owner.username, newSlug);
          expect(h.headOf(at)).toBe(before);
          const sha = h.roundTrip(`${owner.username}/${newSlug}`, owner);
          expect(h.headOf(at)).toBe(sha);
          if (keyed)
            expect(existsSync(h.legacyPath(owner.username, newSlug))).toBe(
              false,
            );
        });

        test(`a ${kind} keeps its old and new URLs after a transfer`, async () => {
          const source = await h.createWorkspace([owner, teammate]);
          const target = await h.createWorkspace([teammate]);
          const repository = await h.createRepository({
            owner,
            organizationId: source.id,
            visibility,
            keyed,
          });
          const oldPath = `${owner.username}/${repository.slug}`;
          h.roundTrip(oldPath, teammate);

          const { transferRepository } = await h.graphql(teammate, TRANSFER, {
            input: {
              rowId: repository.id,
              toIdpOrganizationId: target.idpOrganizationId,
            },
          });
          expect(transferRepository).toEqual({
            error: null,
            ownerUsername: teammate.username,
          });

          const at = storageAt(
            repository,
            keyed,
            teammate.username,
            repository.slug,
          );
          const viaNew = h.roundTrip(
            `${teammate.username}/${repository.slug}`,
            teammate,
          );
          expect(h.headOf(at)).toBe(viaNew);
          const viaOld = h.roundTrip(oldPath, teammate);
          expect(h.headOf(at)).toBe(viaOld);
          if (keyed)
            expect(
              existsSync(h.legacyPath(teammate.username, repository.slug)),
            ).toBe(false);
        });

        test(`deleting a ${kind} removes its storage and nothing else`, async () => {
          const repository = await h.createRepository({
            owner,
            visibility,
            keyed,
          });
          const neighbor = await h.createRepository({ owner, keyed });
          const at = storageAt(
            repository,
            keyed,
            owner.username,
            repository.slug,
          );
          expect(h.hasStorage(at)).toBe(true);

          await h.graphql(owner, DELETE, { rowId: repository.id });

          expect(existsSync(at)).toBe(false);
          h.roundTrip(`${owner.username}/${neighbor.slug}`, owner);
        });
      }

    test("the database refuses a storage key that is not the repository's own id", async () => {
      const [mine, theirs] = [
        await h.createRepository({ owner, keyed: true }),
        await h.createRepository({ owner: teammate, keyed: true }),
      ];
      expect(
        (async () =>
          await h.db
            .update(schema.repositoryTable)
            .set({ storageKey: theirs.id })
            .where(eq(schema.repositoryTable.id, mine.id)))(),
      ).rejects.toThrow();
    });

    test("where a repository is stored is not in the API", async () => {
      const repository = await h.createRepository({ owner, keyed: true });
      const refused = h.graphql(
        owner,
        /* GraphQL */ `
          mutation ($rowId: UUID!, $storageKey: UUID) {
            updateRepository(
              input: { rowId: $rowId, patch: { storageKey: $storageKey } }
            ) {
              clientMutationId
            }
          }
        `,
        { rowId: repository.id, storageKey: null },
      );
      expect(refused).rejects.toThrow();
      const [row] = await h.db
        .select({ storageKey: schema.repositoryTable.storageKey })
        .from(schema.repositoryTable)
        .where(eq(schema.repositoryTable.id, repository.id));
      expect(row?.storageKey).toBe(repository.id);
    });

    test("nothing touches the API's own volume when arbor-git serves git", () => {
      if (backend === "arbor-git") expect(existsSync(h.localRoot)).toBe(false);
    });
  });
}
