import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";

import { eq, inArray } from "drizzle-orm";

import * as schema from "lib/db/schema";
import { deleteUserByIdentity } from "lib/idp/deletion";
import { NAME_UNAVAILABLE_MESSAGE } from "lib/repository/formerPath";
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

/** As arbor-app sends it, to follow the repository to its new URL */
const RENAME_AND_READ = /* GraphQL */ `
  mutation RenameRepository($input: RenameRepositoryInput!) {
    renameRepository(input: $input) {
      repository {
        rowId
        name
        slug
        owner {
          rowId
          username
        }
        organization {
          rowId
          idpOrganizationId
          slug
        }
      }
      error
    }
  }
`;

const INITIALIZE_AND_READ = /* GraphQL */ `
  mutation ($repositoryId: UUID!) {
    initializeRepository(input: { repositoryId: $repositoryId }) {
      success
      error
      repository {
        rowId
        slug
        owner {
          username
        }
      }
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

const CREATE = /* GraphQL */ `
  mutation ($input: CreateRepositoryWithGitInput!) {
    createRepositoryWithGit(input: $input) {
      rowId
      ownerUsername
      slug
      error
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

    test("an identity provider outage answers 'try again', and stops nothing else", async () => {
      // Nothing listens there, so no session token can be checked
      const base = await h.startApi(h.apiDir, {
        AUTH_BASE_URL: "http://127.0.0.1:9",
      });
      const [open, closed] = [
        await h.createRepository({ owner, keyed: true }),
        await h.createRepository({ owner, keyed: true, visibility: "private" }),
      ];
      const session = { ...owner, token: "a-session-token" };
      const refs = (slug: string, service: string) =>
        fetch(
          `${base}/git/${owner.username}/${slug}.git/info/refs?service=${service}`,
          {
            headers: {
              authorization: `Basic ${btoa(`x:${session.token}`)}`,
            },
          },
        );

      for (const response of [
        await refs(closed.slug, "git-upload-pack"),
        await refs(closed.slug, "git-receive-pack"),
        await refs(open.slug, "git-receive-pack"),
      ]) {
        expect(response.status).toBe(503);
        expect(response.headers.get("www-authenticate")).toBeNull();
        expect(response.headers.get("retry-after")).toBe("10");
      }
      // Anyone may read this one, so a token that cannot be checked still can
      expect((await refs(open.slug, "git-upload-pack")).status).toBe(200);

      // A read by the app does not say whether a private repository exists
      const branches = (slug: string) =>
        fetch(`${base}/git/${owner.username}/${slug}/branches`, {
          headers: { authorization: `Bearer ${session.token}` },
        });
      expect((await branches(closed.slug)).status).toBe(503);
      expect((await branches("no-such-repository")).status).toBe(503);

      const post = (path: string, body: object) =>
        fetch(`${base}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${session.token}`,
          },
          body: JSON.stringify(body),
        });
      const graphql = await post("/graphql", { query: "{ __typename }" });
      expect(graphql.status).toBe(503);
      expect(await graphql.json()).toMatchObject({
        errors: [
          {
            message: "Sign-in is temporarily unavailable, try again shortly",
            extensions: { code: "UNAVAILABLE" },
          },
        ],
      });
      const mcp = await post("/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      expect(mcp.status).toBe(503);

      // Access tokens do not need the identity provider
      h.roundTrip(`${owner.username}/${closed.slug}`, owner, base);
    });

    test("credentials that can never work are refused, so git asks again", async () => {
      // Vouches for everyone as a new account with the owner's email address
      const identityProvider = Bun.serve({
        port: 0,
        fetch: () =>
          Response.json({
            sub: crypto.randomUUID(),
            email: `${owner.username}@example.com`,
            preferred_username: "another-account",
          }),
      });
      try {
        const base = await h.startApi(h.apiDir, {
          AUTH_BASE_URL: `http://127.0.0.1:${identityProvider.port}`,
        });
        const [open, closed] = [
          await h.createRepository({ owner, keyed: true }),
          await h.createRepository({
            owner,
            keyed: true,
            visibility: "private",
          }),
        ];
        const path = (slug: string) => `${base}/git/${owner.username}/${slug}`;

        // An email another account holds, and a password that is no token
        for (const token of ["a-session-token", "пароль"]) {
          const authorization = `Basic ${Buffer.from(`x:${token}`).toString("base64")}`;
          const refs = (slug: string, service: string) =>
            fetch(`${path(slug)}.git/info/refs?service=${service}`, {
              headers: { authorization },
            });

          for (const response of [
            await refs(closed.slug, "git-upload-pack"),
            await refs(open.slug, "git-receive-pack"),
          ]) {
            expect(response.status).toBe(401);
            expect(response.headers.get("www-authenticate")).toContain("Basic");
          }
          const branches = await fetch(`${path(open.slug)}/branches`, {
            headers: { authorization },
          });
          expect(branches.status).toBe(200);
        }
      } finally {
        await identityProvider.stop(true);
      }
    });

    test("a rename answers with the repository as it is now", async () => {
      const workspace = await h.createWorkspace([owner]);
      for (const organization of [null, workspace]) {
        const repository = await h.createRepository({
          owner,
          visibility: "private",
          organizationId: organization?.id,
          keyed: true,
        });
        const newSlug = `${repository.slug}-renamed`;
        const { renameRepository } = await h.graphql(owner, RENAME_AND_READ, {
          input: { rowId: repository.id, newSlug, newName: "Renamed" },
        });
        expect(renameRepository).toEqual({
          repository: {
            rowId: repository.id,
            name: "Renamed",
            slug: newSlug,
            owner: { rowId: owner.id, username: owner.username },
            organization: organization && {
              rowId: organization.id,
              idpOrganizationId: organization.idpOrganizationId,
              slug: organization.slug,
            },
          },
          error: null,
        });

        // The same name again: refused, with no repository
        const other = await h.createRepository({
          owner,
          organizationId: organization?.id,
          keyed: true,
        });
        const refused = await h.graphql(owner, RENAME_AND_READ, {
          input: { rowId: other.id, newSlug },
        });
        expect(refused.renameRepository).toEqual({
          repository: null,
          error: "A repository with that slug already exists",
        });
      }
    });

    test("setting up storage answers with the repository", async () => {
      const repository = await h.createRepository({ owner, keyed: true });
      rmSync(h.idPath(repository.id), { recursive: true });
      const { initializeRepository } = await h.graphql(
        owner,
        INITIALIZE_AND_READ,
        { repositoryId: repository.id },
      );
      expect(initializeRepository).toEqual({
        success: true,
        error: null,
        repository: {
          rowId: repository.id,
          slug: repository.slug,
          owner: { username: owner.username },
        },
      });
      expect(h.hasStorage(h.idPath(repository.id))).toBe(true);
    });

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

        test(`a ${kind} keeps its URL when its creator's account is deleted`, async () => {
          const creator = await h.createUser();
          const team = await h.createWorkspace([creator, teammate]);
          const repository = await h.createRepository({
            owner: creator,
            organizationId: team.id,
            visibility,
            keyed,
          });
          const path = `${creator.username}/${repository.slug}`;
          const usernameOf = async () =>
            (
              await h.db
                .select({ username: schema.userTable.username })
                .from(schema.userTable)
                .where(eq(schema.userTable.id, creator.id))
            )[0]?.username as string;
          const [account] = await h.db
            .select()
            .from(schema.userTable)
            .where(eq(schema.userTable.id, creator.id));

          await deleteUserByIdentity(
            h.db,
            account?.identityProviderId as string,
          );

          const username = await usernameOf();
          const at = storageAt(
            repository,
            keyed,
            creator.username,
            repository.slug,
          );
          expect(h.roundTrip(path, teammate)).toBe(h.headOf(at));
          if (!keyed) {
            // Its storage needs the username until it has moved
            expect(username).toBe(creator.username);
            return;
          }
          expect(username).toMatch(/^deleted-/);
          expect(h.roundTrip(`${username}/${repository.slug}`, teammate)).toBe(
            h.headOf(at),
          );

          // Whoever has the username next cannot put a repository there, by
          // renaming one or by taking one over
          const next = await h.createUser(creator.username);
          const own = await h.createRepository({ owner: next, keyed: true });
          const renamed = await h.graphql(next, RENAME, {
            input: { rowId: own.id, newSlug: repository.slug },
          });
          expect(renamed.renameRepository.error).toBe(NAME_UNAVAILABLE_MESSAGE);

          const [from, to] = [
            await h.createWorkspace([owner, next]),
            await h.createWorkspace([next]),
          ];
          const namesake = await h.createRepository({
            owner,
            organizationId: from.id,
            slug: repository.slug,
            keyed: true,
          });
          const moved = await h.graphql(next, TRANSFER, {
            input: {
              rowId: namesake.id,
              toIdpOrganizationId: to.idpOrganizationId,
            },
          });
          expect(moved.transferRepository.error).toBe(NAME_UNAVAILABLE_MESSAGE);
          expect(h.roundTrip(path, teammate)).toBe(h.headOf(at));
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
          // Done, so nothing is left for the sweep
          expect(
            await h.db
              .select()
              .from(schema.repositoryStorageTaskTable)
              .where(
                eq(
                  schema.repositoryStorageTaskTable.repositoryId,
                  repository.id,
                ),
              ),
          ).toEqual([]);
          h.roundTrip(`${owner.username}/${neighbor.slug}`, owner);
        });
      }

    for (const visibility of ["public", "private"] as const)
      test(`a new ${visibility} repository is stored under its id and served by its URL`, async () => {
        const slug = `new-${crypto.randomUUID().slice(0, 8)}`;
        const { createRepositoryWithGit: created } = await h.graphql(
          owner,
          CREATE,
          { input: { name: slug, slug, visibility } },
        );
        expect(created).toMatchObject({
          error: null,
          slug,
          ownerUsername: owner.username,
        });

        const work = h.workDir();
        h.git(["init", "-q", "-b", "master", work]);
        const first = h.commit(work);
        const path = `${owner.username}/${slug}`;
        const pushed = h.git(
          ["push", "-q", h.cloneUrl(path, owner), "master"],
          work,
        );
        expect(pushed.err).toBe("");
        expect(h.headOf(h.idPath(created.rowId))).toBe(first);
        const sha = h.roundTrip(path, owner);
        expect(h.headOf(h.idPath(created.rowId))).toBe(sha);
        expect(existsSync(h.legacyPath(owner.username, slug))).toBe(false);
      });

    test("a name whose old storage was left behind starts empty when it is used again", async () => {
      const repository = await h.createRepository({ owner, keyed: false });
      // As a deletion whose storage removal failed leaves it
      await h.db
        .delete(schema.repositoryTable)
        .where(eq(schema.repositoryTable.id, repository.id));
      const leftover = h.legacyPath(owner.username, repository.slug);
      const before = h.headOf(leftover);

      const { createRepositoryWithGit: created } = await h.graphql(
        owner,
        CREATE,
        { input: { name: "again", slug: repository.slug } },
      );
      expect(created.error).toBeNull();
      const refs = h.git([
        "ls-remote",
        h.cloneUrl(`${owner.username}/${repository.slug}`, owner),
      ]);
      expect(refs).toMatchObject({ ok: true, out: "" });
      expect(h.headOf(leftover)).toBe(before);
    });

    test("a creation whose storage fails leaves no repository, and its storage is recorded for removal", async () => {
      const slug = `failed-${crypto.randomUUID().slice(0, 8)}`;
      const resume = await h.breakStorage();
      const { createRepositoryWithGit: failed } = await h.graphql(
        owner,
        CREATE,
        { input: { name: slug, slug } },
      );
      await resume();
      expect(failed.rowId).toBeNull();
      expect(failed.error).not.toBeNull();

      expect(
        await h.db
          .select()
          .from(schema.repositoryTable)
          .where(eq(schema.repositoryTable.slug, slug)),
      ).toEqual([]);
      const recorded = await h.db
        .select()
        .from(schema.repositoryStorageTaskTable);
      expect(recorded.length).toBeGreaterThan(0);

      // The name is free again at once
      const { createRepositoryWithGit: retried } = await h.graphql(
        owner,
        CREATE,
        { input: { name: slug, slug } },
      );
      expect(retried.error).toBeNull();
      // and nothing recorded names a repository that exists
      expect(recorded.map((task) => task.repositoryId)).not.toContain(
        retried.rowId,
      );
    }, 60_000);

    test("a starting API removes recorded storage, and never a live repository's", async () => {
      const [gone, live] = [
        await h.createRepository({ owner, keyed: true }),
        await h.createRepository({ owner, keyed: true }),
      ];
      await h.db
        .delete(schema.repositoryTable)
        .where(eq(schema.repositoryTable.id, gone.id));
      await h.db.insert(schema.repositoryStorageTaskTable).values(
        [gone, live].map(({ id }) => ({
          repositoryId: id,
          lastAttemptAt: new Date(Date.now() - 86_400_000).toISOString(),
        })),
      );

      await h.startApi(h.apiDir);
      while (existsSync(h.idPath(gone.id))) await Bun.sleep(50);
      const left = () =>
        h.db
          .select()
          .from(schema.repositoryStorageTaskTable)
          .where(
            inArray(schema.repositoryStorageTaskTable.repositoryId, [
              gone.id,
              live.id,
            ]),
          );
      while ((await left()).length > 0) await Bun.sleep(50);
      h.roundTrip(`${owner.username}/${live.slug}`, owner);
    }, 60_000);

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

    test("a person changes their profile, and nothing else about their account", async () => {
      const person = await h.createUser();
      const update = (patch: Record<string, unknown>) =>
        h.graphql(
          person,
          /* GraphQL */ `
            mutation ($input: UpdateUserInput!) {
              updateUser(input: $input) {
                user {
                  rowId
                }
              }
            }
          `,
          { input: { rowId: person.id, patch } },
        );
      const row = async () => {
        const [found] = await h.db
          .select()
          .from(schema.userTable)
          .where(eq(schema.userTable.id, person.id));
        return found!;
      };
      const before = await row();

      const moment = "2001-01-01T00:00:00.000Z";
      for (const patch of [
        { createdAt: moment },
        { updatedAt: moment },
        { rowId: crypto.randomUUID() },
        { identityProviderId: "someone-else" },
        { email: "someone-else@example.com" },
        { username: "someone-else" },
      ])
        await expect(update({ bio: "x", ...patch })).rejects.toThrow(
          /is not defined by type/,
        );
      expect(await row()).toEqual(before);

      await update({ bio: "Hello" });
      expect(await row()).toMatchObject({
        bio: "Hello",
        createdAt: before.createdAt,
      });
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
