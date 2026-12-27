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
          if (from.name !== repository.slug || dryRun) return "already-moved";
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

    test("loses no accepted push while people keep working", async () => {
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
          h.git(["--git-dir", h.idPath(repository.id), "fsck", "--strict"]).ok,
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
    }, 120_000);
  });
}
