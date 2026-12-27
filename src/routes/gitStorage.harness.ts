import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import { generatePersonalAccessToken } from "lib/auth/personalAccessToken";
import * as schema from "lib/db/schema";

import type { ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";

/**
 * Test support: a real Arbor API over a real Postgres and real bare git
 * repositories, driven by the real `git` client through clone URLs.
 *
 * `backend: "arbor-git"` also runs a real arbor-git process (the binary at
 * `ARBOR_GIT_BIN`) and points the API at it, as in production. `apiDir` boots
 * another checkout of the API, to check two versions against one database
 */

const freePort = () =>
  new Promise<number>((done, fail) => {
    const server = createServer();
    server.on("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });

const waitFor = async (url: string, child: ChildProcess, log: string[]) => {
  for (let attempt = 0; attempt < 240; attempt++) {
    if (child.exitCode !== null) break;
    const up = await fetch(url)
      .then((response) => response.ok)
      .catch(() => false);
    if (up) return;
    await Bun.sleep(250);
  }
  throw new Error(`${url} did not come up:\n${log.join("").slice(-4000)}`);
};

const collect = (child: ChildProcess) => {
  const log: string[] = [];
  child.stdout?.on("data", (chunk) => log.push(String(chunk)));
  child.stderr?.on("data", (chunk) => log.push(String(chunk)));
  return log;
};

export interface TestUser {
  id: string;
  username: string;
  token: string;
}

type RepositoryRow = typeof schema.repositoryTable.$inferSelect;

export interface GitStorageHarnessOptions {
  databaseUrl: string;
  backend: "local" | "arbor-git";
  /** Boot this checkout of the API instead of the current one */
  apiDir?: string;
}

const REPOSITORY_ROOT = resolve(import.meta.dir, "../..");

export const startGitStorageHarness = async ({
  databaseUrl,
  backend,
  apiDir = REPOSITORY_ROOT,
}: GitStorageHarnessOptions) => {
  const root = mkdtempSync(join(tmpdir(), "arbor-storage-it-"));
  const storageRoot = join(root, "storage");
  mkdirSync(storageRoot);
  // A decoy: with arbor-git on, nothing may ever be read or written here
  const localRoot = backend === "local" ? storageRoot : join(root, "local");

  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const db = drizzle({ client: pool, schema, casing: "snake_case" });
  await migrate(db, {
    migrationsFolder: join(REPOSITORY_ROOT, "src/generated/drizzle"),
  });

  const children: ChildProcess[] = [];
  const logs = { api: [] as string[], arborGit: [] as string[] };

  let grpcUrl = "";
  let arborGit: ChildProcess | undefined;
  if (backend === "arbor-git") {
    const [grpcPort, httpPort] = [await freePort(), await freePort()];
    const child = spawn(process.env.ARBOR_GIT_BIN as string, {
      env: {
        ...process.env,
        STORAGE_PATH: storageRoot,
        GRPC_PORT: String(grpcPort),
        HTTP_PORT: String(httpPort),
      },
    });
    children.push(child);
    arborGit = child;
    logs.arborGit = collect(child);
    await waitFor(`http://127.0.0.1:${httpPort}/ready`, child, logs.arborGit);
    grpcUrl = `127.0.0.1:${grpcPort}`;
  }

  const backendEnv = {
    GIT_REPOS_PATH: localRoot,
    USE_ARBOR_GIT: String(backend === "arbor-git"),
    GIT_SERVICE_URL: grpcUrl,
  };

  /**
   * Make storage fail until the returned function is called: arbor-git stops
   * answering without closing its connections, and the local volume refuses
   * new repositories
   */
  const breakStorage = async () => {
    if (arborGit) {
      arborGit.kill("SIGSTOP");
      return async () => {
        arborGit?.kill("SIGCONT");
      };
    }
    const ids = join(storageRoot, "_id");
    mkdirSync(ids, { recursive: true });
    chmodSync(ids, 0o500);
    return async () => chmodSync(ids, 0o700);
  };

  /** Boot an API process against the shared database and storage */
  const startApi = async (dir: string, env: Record<string, string> = {}) => {
    const [port, internalPort] = [await freePort(), await freePort()];
    const child = spawn("bun", ["run", "src/server.ts"], {
      cwd: dir,
      env: {
        ...process.env,
        ...backendEnv,
        DATABASE_URL: databaseUrl,
        GRAPHQL_DATABASE_URL: "",
        PORT: String(port),
        INTERNAL_PORT: String(internalPort),
        CORS_ALLOWED_ORIGINS: "http://localhost:3000",
        // As CI boots it: neither development (TLS) nor production
        NODE_ENV: "test",
        GRAPHILE_ENV: "development",
        AUTHZ_API_URL: "http://127.0.0.1:9",
        AUTHZ_SERVICE_KEY: "test-placeholder",
        ...env,
      },
    });
    children.push(child);
    const log = collect(child);
    logs.api = log;
    const url = `http://127.0.0.1:${port}`;
    await waitFor(`${url}/health`, child, log);
    return url;
  };

  let apiUrl = await startApi(apiDir);

  const workDir = () => mkdtempSync(join(root, "work-"));

  /** Run git; `ok` says whether it succeeded */
  const git = (args: string[], cwd = root) => {
    const result = spawnSync("git", args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
      encoding: "utf8",
    });
    return {
      ok: result.status === 0,
      out: result.stdout.trim(),
      err: result.stderr,
    };
  };

  /** The clone URL, with a user's credentials when given */
  const cloneUrl = (path: string, user?: TestUser | null, base = apiUrl) => {
    const url = new URL(`${base}/git/${path}.git`);
    if (user) {
      url.username = user.username;
      url.password = user.token;
    }
    return url.toString();
  };

  const createUser = async (
    username = `u-${randomUUID().slice(0, 8)}`,
  ): Promise<TestUser> => {
    const [user] = await db
      .insert(schema.userTable)
      .values({
        identityProviderId: randomUUID(),
        name: username,
        username,
        email: `${username}@example.com`,
      })
      .returning();
    const { token, tokenHash, tokenPrefix } = generatePersonalAccessToken();
    await db.insert(schema.personalAccessTokenTable).values({
      userId: user!.id,
      name: "test",
      tokenHash,
      tokenPrefix,
    });
    return { id: user!.id, username, token };
  };

  /** A workspace with these members, each an admin */
  const createWorkspace = async (members: TestUser[]) => {
    const slug = `w-${randomUUID().slice(0, 8)}`;
    const [organization] = await db
      .insert(schema.organizationTable)
      .values({ idpOrganizationId: randomUUID(), name: slug, slug })
      .returning();
    const confirmedAt = new Date().toISOString();
    for (const member of members) {
      await db.insert(schema.organizationMemberTable).values({
        userId: member.id,
        organizationId: organization!.id,
        roles: ["admin"],
        syncedAt: confirmedAt,
        sessionConfirmedAt: confirmedAt,
      });
    }
    return organization!;
  };

  const legacyPath = (ownerUsername: string, slug: string) =>
    join(storageRoot, ownerUsername, `${slug}.git`);
  const idPath = (repositoryId: string) =>
    join(storageRoot, "_id", `${repositoryId}.git`);

  /** A repository row with storage holding one commit on `master` */
  const createRepository = async ({
    owner,
    organizationId = null,
    visibility = "public",
    slug: chosenSlug,
    keyed,
  }: {
    owner: TestUser;
    organizationId?: string | null;
    visibility?: "public" | "private";
    slug?: string;
    /** Stored under its id rather than at the legacy path */
    keyed: boolean;
  }): Promise<RepositoryRow> => {
    const id = randomUUID();
    const slug = chosenSlug ?? `r-${id.slice(0, 8)}`;
    const [repository] = await db
      .insert(schema.repositoryTable)
      .values({
        id,
        name: slug,
        slug,
        ownerId: owner.id,
        organizationId,
        visibility,
        storageKey: keyed ? id : null,
      })
      .returning();
    const bare = keyed ? idPath(id) : legacyPath(owner.username, slug);
    git(["init", "-q", "--bare", "-b", "master", bare]);
    const work = workDir();
    git(["init", "-q", "-b", "master", work]);
    writeFileSync(join(work, "README.md"), `# ${slug}\n`);
    git(["add", "."], work);
    git(["commit", "-qm", "first"], work);
    const pushed = git(["push", "-q", bare, "master"], work);
    if (!pushed.ok) throw new Error(pushed.err);
    return repository!;
  };

  /** Commit a new file in a clone and return the commit */
  const commit = (work: string, file = `${randomUUID()}.txt`) => {
    writeFileSync(join(work, file), randomUUID());
    git(["add", "."], work);
    git(["commit", "-qm", file], work);
    return git(["rev-parse", "HEAD"], work).out;
  };

  /**
   * Clone, push and fetch through a clone URL, as three separate checkouts
   * would: throws with git's own error when any of them fails
   * @returns The commit pushed
   */
  const roundTrip = (path: string, user: TestUser | null, base = apiUrl) => {
    const url = cloneUrl(path, user, base);
    const [writer, reader] = [workDir(), workDir()];
    for (const work of [writer, reader]) {
      const cloned = git(["clone", "-q", url, work]);
      if (!cloned.ok) throw new Error(`clone ${path}: ${cloned.err}`);
    }
    const sha = commit(writer);
    const pushed = git(["push", "-q", "origin", "master"], writer);
    if (!pushed.ok) throw new Error(`push ${path}: ${pushed.err}`);
    const fetched = git(["fetch", "-q", "origin"], reader);
    if (!fetched.ok) throw new Error(`fetch ${path}: ${fetched.err}`);
    const head = git(["rev-parse", "origin/master"], reader).out;
    if (head !== sha) throw new Error(`fetched ${head}, pushed ${sha}`);
    return sha;
  };

  const graphql = async <T = Record<string, any>>(
    user: TestUser,
    query: string,
    variables: Record<string, unknown> = {},
    base = apiUrl,
  ): Promise<T> => {
    const response = await fetch(`${base}/graphql`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${user.token}`,
      },
      body: JSON.stringify({ query, variables }),
    });
    const body = (await response.json()) as { data?: T; errors?: unknown };
    if (body.errors || !body.data)
      throw new Error(
        `${JSON.stringify(body.errors)}\n${logs.api.join("").slice(-2000)}`,
      );
    return body.data;
  };

  return {
    db,
    pool,
    root,
    storageRoot,
    localRoot,
    logs,
    backendEnv,
    get apiUrl() {
      return apiUrl;
    },
    apiDir,
    startApi,
    breakStorage,
    /** Send everything after this to another booted API */
    useApi: (url: string) => {
      apiUrl = url;
    },
    git,
    workDir,
    commit,
    cloneUrl,
    roundTrip,
    graphql,
    createUser,
    createWorkspace,
    createRepository,
    legacyPath,
    idPath,
    hasStorage: (path: string) => existsSync(join(path, "HEAD")),
    headOf: (path: string) =>
      git(["--git-dir", path, "rev-parse", "refs/heads/master"]).out,
    stop: async () => {
      for (const child of children) child.kill("SIGKILL");
      await pool.end();
      await rm(root, { recursive: true, force: true });
    },
  };
};

export type GitStorageHarness = Awaited<
  ReturnType<typeof startGitStorageHarness>
>;

/** Which storage backends this run can exercise */
export const availableBackends = (): GitStorageHarnessOptions["backend"][] =>
  process.env.ARBOR_GIT_BIN ? ["local", "arbor-git"] : ["local"];
