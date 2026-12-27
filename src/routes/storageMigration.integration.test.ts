import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { eq } from "drizzle-orm";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import { migrateStorage } from "lib/repository/migrateStorage";
import {
  availableBackends,
  startGitStorageHarness,
} from "./gitStorage.harness";

import type { GitStorageHarness, TestUser } from "./gitStorage.harness";

/**
 * `src/scripts/migrateStorageToIds.ts`, run as an operator runs it, against a
 * live API with real repositories. Uses databases of its own beside the one at
 * `GIT_STORAGE_TEST_DATABASE_URL` (skipped when unset), since it moves every
 * repository it finds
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
    }
  }
`;

for (const backend of DATABASE_URL ? availableBackends() : []) {
  describe(`storage migration on ${backend}`, () => {
    const database = `migrate_${crypto.randomUUID().replaceAll("-", "")}`;
    let admin: Pool;
    let h: GitStorageHarness;
    let databaseUrl: string;
    let owner: TestUser;
    let teammate: TestUser;
    let dump: string;

    beforeAll(async () => {
      admin = new Pool({ connectionString: DATABASE_URL, max: 1 });
      await admin.query(`create database ${database}`);
      const url = new URL(DATABASE_URL as string);
      url.pathname = `/${database}`;
      databaseUrl = url.toString();
      h = await startGitStorageHarness({ databaseUrl, backend });
      owner = await h.createUser();
      teammate = await h.createUser();
      dump = join(h.root, "dump.sql");
      writeFileSync(dump, "-- PostgreSQL database dump\n");
    }, 90_000);

    afterAll(async () => {
      await h?.stop();
      await admin?.query(`drop database if exists ${database} with (force)`);
      await admin?.end();
    });

    const migrate = (args: string[], env: Record<string, string> = {}) =>
      new Promise<{ code: number | null; out: string }>((done) => {
        const child = spawn(
          "bun",
          ["run", "src/scripts/migrateStorageToIds.ts", ...args],
          {
            cwd: resolve(import.meta.dir, "../.."),
            env: {
              ...process.env,
              ...h.backendEnv,
              DATABASE_URL: databaseUrl,
              CORS_ALLOWED_ORIGINS: "http://localhost:3000",
              NODE_ENV: "test",
              KUBERNETES_SERVICE_HOST: "test",
              ...env,
            },
          },
        );
        const out: string[] = [];
        child.stdout.on("data", (chunk) => out.push(String(chunk)));
        child.stderr.on("data", (chunk) => out.push(String(chunk)));
        child.on("close", (code) => done({ code, out: out.join("") }));
      });

    const keyOf = async (id: string) =>
      (
        await h.db
          .select({ storageKey: schema.repositoryTable.storageKey })
          .from(schema.repositoryTable)
          .where(eq(schema.repositoryTable.id, id))
      )[0]?.storageKey;

    test("refuses to apply without a dump, outside the cluster, or with a flag it does not know", async () => {
      const repository = await h.createRepository({ owner, keyed: false });
      const empty = join(h.root, "empty.sql");
      writeFileSync(empty, "");
      for (const { args, env } of [
        { args: ["--apply"] },
        { args: ["--apply", "--backup"] },
        { args: ["--apply", "--backup", empty] },
        { args: ["--apply", "--backup", join(h.root, "missing.sql")] },
        { args: ["--aply", "--backup", dump] },
        {
          args: ["--apply", "--backup", dump],
          env: { KUBERNETES_SERVICE_HOST: "" },
        },
      ])
        expect((await migrate(args, env)).code).toBe(1);

      expect(await keyOf(repository.id)).toBeNull();
      expect(h.hasStorage(h.legacyPath(owner.username, repository.slug))).toBe(
        true,
      );
    }, 60_000);

    test("moves every repository, keeps every clone URL, and can be repeated and undone", async () => {
      const [source, target] = [
        await h.createWorkspace([owner, teammate]),
        await h.createWorkspace([teammate]),
      ];
      const repositories = [
        await h.createRepository({ owner, keyed: false }),
        await h.createRepository({
          owner,
          keyed: false,
          visibility: "private",
        }),
        await h.createRepository({
          owner,
          keyed: false,
          visibility: "private",
          organizationId: source.id,
        }),
      ];
      const alreadyKeyed = await h.createRepository({ owner, keyed: true });
      const moved = await h.createRepository({
        owner,
        keyed: false,
        visibility: "private",
        organizationId: source.id,
      });
      const { transferRepository } = await h.graphql(teammate, TRANSFER, {
        input: {
          rowId: moved.id,
          toIdpOrganizationId: target.idpOrganizationId,
        },
      });
      expect(transferRepository.error).toBeNull();

      /** Clone URLs, the user reading them, and where the storage was */
      const urls = [
        ...repositories.map((repository) => ({
          id: repository.id,
          path: `${owner.username}/${repository.slug}`,
          user: owner,
          legacy: h.legacyPath(owner.username, repository.slug),
        })),
        {
          id: moved.id,
          path: `${teammate.username}/${moved.slug}`,
          user: teammate,
          legacy: h.legacyPath(teammate.username, moved.slug),
        },
        // The path it had before its transfer
        {
          id: moved.id,
          path: `${owner.username}/${moved.slug}`,
          user: teammate,
          legacy: h.legacyPath(teammate.username, moved.slug),
        },
      ];
      // A checkout from before, which must keep pushing afterwards
      const checkout = h.workDir();
      h.git(["clone", "-q", h.cloneUrl(urls[1]!.path, owner), checkout]);
      const refsOf = () =>
        urls.map(({ path, user }) => {
          const refs = h.git(["ls-remote", h.cloneUrl(path, user)]);
          expect(refs.err).toBe("");
          return refs.out;
        });
      const before = refsOf();

      const dry = await migrate([]);
      expect(dry.code).toBe(0);
      for (const { id } of urls) expect(dry.out).toContain(`moved: ${id}`);
      expect(dry.out).toContain(`done: ${alreadyKeyed.id}`);
      for (const { id, legacy } of urls) {
        expect(await keyOf(id)).toBeNull();
        expect(h.hasStorage(legacy)).toBe(true);
      }

      const applied = await migrate(["--apply", "--backup", dump]);
      expect(applied.out).toContain("0 under their owner");
      expect(applied.code).toBe(0);
      expect(refsOf()).toEqual(before);
      for (const { id, legacy } of urls) {
        expect(await keyOf(id)).toBe(id);
        expect(h.hasStorage(h.idPath(id))).toBe(true);
        expect(existsSync(legacy)).toBe(false);
      }
      h.commit(checkout);
      expect(h.git(["push", "-q", "origin", "master"], checkout).err).toBe("");
      const heads = urls.map(({ path, user }) => h.roundTrip(path, user));

      const again = await migrate(["--apply", "--backup", dump]);
      expect(again.code).toBe(0);
      expect(again.out).toContain(" 0 moved,");

      // Back, for a version that does not know ids, without losing a push
      const reverted = await migrate(["--revert", "--apply", "--backup", dump]);
      expect(reverted.code).toBe(0);
      for (const [index, { id, legacy }] of urls.entries()) {
        expect(await keyOf(id)).toBeNull();
        if (index !== 3) expect(h.headOf(legacy)).toBe(heads[index] as string);
      }
      for (const { path, user } of urls) h.roundTrip(path, user);
    }, 120_000);

    test("leaves what it cannot be sure about alone, and moves the rest", async () => {
      const [both, missing, halfway, fine] = [
        await h.createRepository({ owner, keyed: false }),
        await h.createRepository({ owner, keyed: false }),
        await h.createRepository({ owner, keyed: false }),
        await h.createRepository({ owner, keyed: false }),
      ];
      const at = (repository: { slug: string }) =>
        h.legacyPath(owner.username, repository.slug);
      const headBefore = h.headOf(at(both));
      h.git(["init", "-q", "--bare", h.idPath(both.id)]);
      const aside = join(h.root, "aside");
      renameSync(at(missing), aside);
      // Stopped between moving the storage and recording it
      mkdirSync(join(h.storageRoot, "_id"), { recursive: true });
      renameSync(at(halfway), h.idPath(halfway.id));

      const dry = await migrate([]);
      expect(dry.code).toBe(1);
      const applied = await migrate(["--apply", "--backup", dump]);
      expect(applied.code).toBe(1);
      for (const { out } of [dry, applied]) {
        expect(out).toContain(`both-exist: ${both.id}`);
        expect(out).toContain(`source-missing: ${missing.id}`);
        expect(out).toContain(`already-moved: ${halfway.id}`);
      }
      expect(applied.out).toContain("2 need attention");
      expect(await keyOf(both.id)).toBeNull();
      expect(h.headOf(at(both))).toBe(headBefore);
      expect(await keyOf(missing.id)).toBeNull();
      expect(await keyOf(halfway.id)).toBe(halfway.id);
      expect(await keyOf(fine.id)).toBe(fine.id);
      h.roundTrip(`${owner.username}/${both.slug}`, owner);
      h.roundTrip(`${owner.username}/${halfway.slug}`, owner);

      // Once a person has cleared them up, the same command finishes
      const { rm } = await import("node:fs/promises");
      await rm(h.idPath(both.id), { recursive: true });
      renameSync(aside, at(missing));
      expect((await migrate(["--apply", "--backup", dump])).code).toBe(0);
      h.roundTrip(`${owner.username}/${both.slug}`, owner);
      h.roundTrip(`${owner.username}/${missing.slug}`, owner);
    }, 120_000);

    test("undoes a migration that stopped half way, and adopts nothing it is not sure of", async () => {
      const [halfway, unsure, both, plain] = [
        await h.createRepository({ owner, keyed: false }),
        await h.createRepository({ owner, keyed: true }),
        await h.createRepository({ owner, keyed: false }),
        await h.createRepository({ owner, keyed: true }),
      ];
      const at = (repository: { slug: string }) =>
        h.legacyPath(owner.username, repository.slug);
      const head = h.headOf(at(halfway));
      // The storage moved, its row does not say so
      mkdirSync(join(h.storageRoot, "_id"), { recursive: true });
      renameSync(at(halfway), h.idPath(halfway.id));
      // Its storage is gone, and something else is at its owner path
      const aside = join(h.root, "unsure");
      renameSync(h.idPath(unsure.id), aside);
      h.git(["init", "-q", "--bare", at(unsure)]);
      h.git(["init", "-q", "--bare", h.idPath(both.id)]);

      const dry = await migrate(["--revert"]);
      const applied = await migrate(["--revert", "--apply", "--backup", dump]);
      for (const { code, out } of [dry, applied]) {
        expect(code).toBe(1);
        expect(out).toContain(`moved: ${halfway.id}`);
        expect(out).toContain(`not-adopted: ${unsure.id}`);
        expect(out).toContain(`both-exist: ${both.id}`);
        expect(out).toContain(`moved: ${plain.id}`);
        expect(out).toContain("2 need attention");
      }
      expect(await keyOf(halfway.id)).toBeNull();
      expect(h.headOf(at(halfway))).toBe(head);
      expect(existsSync(h.idPath(halfway.id))).toBe(false);
      expect(await keyOf(unsure.id)).toBe(unsure.id);
      for (const repository of [halfway, both, plain])
        h.roundTrip(`${owner.username}/${repository.slug}`, owner);

      const { rm } = await import("node:fs/promises");
      await rm(at(unsure), { recursive: true });
      await rm(h.idPath(both.id), { recursive: true });
      renameSync(aside, h.idPath(unsure.id));
      const finished = await migrate(["--revert", "--apply", "--backup", dump]);
      expect(finished.code).toBe(0);
      h.roundTrip(`${owner.username}/${unsure.slug}`, owner);
    }, 120_000);

    test("finishes a revert stopped at any point, and serves a repository it cannot move yet", async () => {
      const repository = await h.createRepository({ owner, keyed: true });
      const legacy = h.legacyPath(owner.username, repository.slug);
      const path = `${owner.username}/${repository.slug}`;
      const db = h.db as unknown as Parameters<typeof migrateStorage>[0];
      const revert = async (
        real: () => "moved" | "busy",
        attempts = 1,
      ): Promise<string | undefined> =>
        (
          await migrateStorage(db, {
            direction: "to-owner",
            apply: true,
            attempts,
            retryDelayMs: 1,
            move: async (from, _to, { dryRun }) => {
              if (from.name !== repository.id) return "already-moved";
              const [atId, atOwner] = [
                existsSync(h.idPath(repository.id)),
                existsSync(legacy),
              ];
              if (atId && atOwner) return "both-exist";
              if (!atId) return atOwner ? "already-moved" : "source-missing";
              return dryRun ? "moved" : real();
            },
          })
        ).find(({ repositoryId }) => repositoryId === repository.id)?.outcome;
      const moveNow = () => {
        mkdirSync(join(h.storageRoot, owner.username), { recursive: true });
        renameSync(h.idPath(repository.id), legacy);
        return "moved" as const;
      };

      expect(await revert(() => "busy", 2)).toBe("busy");
      expect(await keyOf(repository.id)).toBe(repository.id);
      h.roundTrip(path, owner);

      // Stopped before the storage moved
      const stop = () => {
        throw new Error("stopped");
      };
      expect(await revert(stop)).toBe("failed");
      expect(await keyOf(repository.id)).toBeNull();
      expect(await revert(moveNow)).toBe("moved");
      h.roundTrip(path, owner);

      // Stopped after it moved, before that was known
      renameSync(legacy, h.idPath(repository.id));
      expect(
        await revert(() => {
          moveNow();
          return stop();
        }),
      ).toBe("failed");
      expect(await revert(moveNow)).toBe("done");
      expect(await keyOf(repository.id)).toBeNull();
      h.roundTrip(path, owner);
    }, 60_000);

    // The row is held as the migration holds it while the request comes in,
    // and says something else by the time the request gets it
    for (const kind of ["rename", "transfer"] as const)
      for (const keyed of [true, false])
        test(`a ${kind} waiting for ${keyed ? "a revert" : "the migration"} follows the storage`, async () => {
          const source = await h.createWorkspace([owner, teammate]);
          const target = await h.createWorkspace([teammate]);
          const repository = await h.createRepository({
            owner,
            keyed,
            organizationId: source.id,
          });
          const [atOwner, atId] = [
            h.legacyPath(owner.username, repository.slug),
            h.idPath(repository.id),
          ];
          const newSlug = `${repository.slug}-renamed`;
          const request = () =>
            kind === "rename"
              ? h.graphql(owner, RENAME, {
                  input: { rowId: repository.id, newSlug },
                })
              : h.graphql(teammate, TRANSFER, {
                  input: {
                    rowId: repository.id,
                    toIdpOrganizationId: target.idpOrganizationId,
                  },
                });

          let running: ReturnType<typeof request> | undefined;
          await h.db.transaction(async (tx) => {
            const row = eq(schema.repositoryTable.id, repository.id);
            await tx
              .select({ id: schema.repositoryTable.id })
              .from(schema.repositoryTable)
              .where(row)
              .for("update");
            running = request();
            running.catch(() => {});
            for (let tries = 0; tries < 100; tries++) {
              const { rows } = await admin.query(
                "select 1 from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'",
                [database],
              );
              if (rows.length > 0) break;
              await Bun.sleep(50);
              if (tries === 99) throw new Error("the request never waited");
            }
            // A transfer has moved storage at an owner path before it waits
            const from = [
              atId,
              atOwner,
              h.legacyPath(teammate.username, repository.slug),
            ].find((path) => h.hasStorage(path)) as string;
            mkdirSync(join(h.storageRoot, "_id"), { recursive: true });
            mkdirSync(join(h.storageRoot, owner.username), { recursive: true });
            renameSync(from, keyed ? atOwner : atId);
            await tx
              .update(schema.repositoryTable)
              .set({ storageKey: keyed ? null : repository.id })
              .where(row);
          });
          const answer = Object.values((await running) ?? {})[0] as {
            error: string | null;
          };

          if (kind === "rename") {
            expect(answer.error).toBeNull();
            h.roundTrip(`${owner.username}/${newSlug}`, owner);
            return;
          }
          // Refused whole, and it goes through when it is repeated
          expect(answer.error).toBe(
            "The move is temporarily unavailable, try again shortly",
          );
          h.roundTrip(`${owner.username}/${repository.slug}`, owner);
          const repeated = Object.values(await request())[0];
          expect(repeated).toEqual({ error: null });
          h.roundTrip(`${teammate.username}/${repository.slug}`, teammate);
        }, 60_000);

    test("holds a repository still while it moves, and finishes a move whose answer was lost", async () => {
      const repository = await h.createRepository({ owner, keyed: false });
      const row = eq(schema.repositoryTable.id, repository.id);
      const legacy = h.legacyPath(owner.username, repository.slug);
      const db = h.db as unknown as Parameters<typeof migrateStorage>[0];
      let rename: Promise<unknown> | undefined;
      let renamedEarly = false;

      const results = await migrateStorage(db, {
        direction: "to-id",
        apply: true,
        retryDelayMs: 1,
        move: async (from, _to, { dryRun }) => {
          // Every other repository stays as it is
          if (from.name !== repository.slug || dryRun) return "source-missing";
          if (!existsSync(legacy)) return "already-moved";
          // Someone renames it in the middle of the move
          rename = h.db
            .update(schema.repositoryTable)
            .set({ name: "renamed" })
            .where(row)
            .then(() => {
              renamedEarly = existsSync(legacy);
            });
          await Bun.sleep(300);
          mkdirSync(join(h.storageRoot, "_id"), { recursive: true });
          renameSync(legacy, h.idPath(repository.id));
          throw new Error("no answer");
        },
      });
      await rename;

      expect(renamedEarly).toBe(false);
      expect(
        results.find(({ repositoryId }) => repositoryId === repository.id)
          ?.outcome,
      ).toBe("already-moved");
      expect(await keyOf(repository.id)).toBe(repository.id);
      h.roundTrip(`${owner.username}/${repository.slug}`, owner);
    });

    // Only arbor-git waits for running pushes before it moves storage. The local
    // volume (development only) renames under them, which can leave a ref lock
    // behind that refuses every later push
    test.skipIf(backend === "local")(
      "loses no accepted push while people keep working",
      async () => {
        const repositories = await Promise.all(
          Array.from({ length: 12 }, () =>
            h.createRepository({ owner, keyed: false, visibility: "private" }),
          ),
        );
        let migrating = true;
        const accepted = new Map<string, string>();
        let refused = 0;
        const push = (work: string) =>
          new Promise<boolean>((done) =>
            spawn("git", ["push", "-q", "origin", "master"], {
              cwd: work,
              env: { ...process.env, GIT_TERMINAL_PROMPT: "0", HOME: h.root },
            }).on("close", (code) => done(code === 0)),
          );
        const people = repositories.slice(-4).map(async (repository) => {
          const work = h.workDir();
          h.git([
            "clone",
            "-q",
            h.cloneUrl(`${owner.username}/${repository.slug}`, owner),
            work,
          ]);
          while (migrating) {
            const sha = h.commit(work);
            if (await push(work)) accepted.set(repository.id, sha);
            else refused++;
          }
          // Whatever was refused goes through when it is repeated
          const sha = h.commit(work);
          expect(await push(work)).toBe(true);
          accepted.set(repository.id, sha);
          expect(
            h.git(["--git-dir", h.idPath(repository.id), "fsck", "--strict"])
              .ok,
          ).toBe(true);
        });

        await Bun.sleep(500);
        const applied = await migrate(["--apply", "--backup", dump]);
        expect(applied.code).toBe(0);
        migrating = false;
        await Promise.all(people);

        expect(accepted.size).toBe(4);
        for (const [id, sha] of accepted) {
          expect(await keyOf(id)).toBe(id);
          expect(h.headOf(h.idPath(id))).toBe(sha);
        }
        for (const { slug } of repositories)
          expect(existsSync(h.legacyPath(owner.username, slug))).toBe(false);
        console.info(`pushes refused during the move: ${refused}`);
      },
      120_000,
    );
  });
}
