import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";

import { status } from "@grpc/grpc-js";

import {
  advertiseRefsViaBackend,
  receivePackViaBackend,
  uploadPackViaBackend,
} from "lib/git/grpcClient";
import { startSweep } from "lib/sweep";

/** What a failure's message may carry, which no log repeats */
const PRIVATE = "private@example.com";

const SOURCE_ROOT = join(import.meta.dir, "../..");

afterEach(() => {
  mock.restore();
});

/** Run `work` and return what it logged */
const logOf = async (work: () => unknown): Promise<string> => {
  const spies = (["error", "warn"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => {}),
  );

  await work();

  return spies
    .flatMap((spy) => spy.mock.calls.flat())
    .map((part) => (typeof part === "string" ? part : Bun.inspect(part)))
    .join(" ");
};

describe("git backend failures", () => {
  const failure = Object.assign(new Error(`14 UNAVAILABLE: ${PRIVATE}`), {
    code: status.UNAVAILABLE,
    details: PRIVATE,
  });
  const failingStream = () => ({
    write: () => true,
    end: () => {},
    cancel: () => {},
    once: () => {},
    on: (event: string, handler: (arg: unknown) => void) => {
      if (event === "error") queueMicrotask(() => handler(failure));
    },
  });
  const client = {
    advertiseRefs: (_: unknown, callback: (error: Error) => void) =>
      callback(failure),
    receivePack: failingStream,
    uploadPack: failingStream,
  } as never;

  test.each([
    [
      "advertise_refs",
      () => advertiseRefsViaBackend(client, "o", "r", "upload-pack"),
    ],
    [
      "receive_pack",
      () => receivePackViaBackend(client, "o", "r", "u", Buffer.alloc(0)),
    ],
    [
      "upload_pack",
      () => uploadPackViaBackend(client, "o", "r", Buffer.alloc(0)),
    ],
  ])("%s is logged by its gRPC status", async (name, call) => {
    const log = await logOf(call);

    expect(log).toContain(name);
    expect(log).toContain("(code=UNAVAILABLE)");
    expect(log).not.toContain(PRIVATE);
  });
});

test("a failed sweep is logged without its message", async () => {
  const log = await logOf(async () => {
    const stop = startSweep("Test", async () => {
      throw Object.assign(new Error(PRIVATE), { code: "57P01" });
    });
    await Bun.sleep(1);
    stop();
  });

  expect(log).toBe("[Test] Sweep failed: Error (code=57P01)");
});

test.each(["pgPool", "graphqlPgPool"])(
  "%s logs an idle connection's error without its message",
  async (name) => {
    // A fresh copy, past any mock of the module another file left
    const db = await import(`../db/db.ts?${"idle"}`);
    const log = await logOf(() =>
      db[name].emit(
        "error",
        Object.assign(new Error(PRIVATE), { code: "57P01" }),
      ),
    );

    expect(log).toEndWith("idle client error: Error (code=57P01)");
  },
);

/** Runs in its own process: both are configured once, from the environment */
const runApart = async (script: string, env: Record<string, string>) => {
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: join(SOURCE_ROOT, ".."),
    env: { ...process.env, ...env },
    stdout: "ignore",
    stderr: "pipe",
  });

  return new Response(child.stderr).text();
};

test("a search server's refusal is logged without its message", async () => {
  const log = await runApart(
    `
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ message: "${PRIVATE}", code: "internal" }, { status: 500 }),
    });
    process.env.MEILISEARCH_URL = "http://localhost:" + server.port;
    process.env.MEILISEARCH_MASTER_KEY = "test";
    const { initializeSearchIndexes } = await import("lib/search/client");
    await initializeSearchIndexes();
    process.exit(0);
    `,
    {},
  );

  expect(log).toContain("[Search] Failed to initialize indexes: Meili");
  expect(log).not.toContain(PRIVATE);
}, 25_000);

test("a git process's own words are logged as a known reason", async () => {
  const reposPath = mkdtempSync(join(tmpdir(), "arbor-stderr-"));
  try {
    const log = await runApart(
      `
      const git = await import("lib/git/smart-http.service");
      await git.advertiseRefs("o", "private-repo", "git-upload-pack", null);
      await git.uploadPack("o", "private-repo", Buffer.alloc(0), null);
      process.exit(0);
      `,
      { GIT_REPOS_PATH: reposPath },
    );

    expect(
      log.match(/exited with code 128: repository not found/g),
    ).toHaveLength(2);
    expect(log).not.toContain("private-repo");
  } finally {
    rmSync(reposPath, { recursive: true, force: true });
  }
}, 25_000);

/** Every call to `console` in a source file */
const consoleCalls = (source: string): string[] =>
  [...source.matchAll(/console\.(?:error|warn|info|log)\(/g)].map((match) => {
    let depth = 0;
    let end = match.index + match[0].length - 1;
    do {
      if (source[end] === "(") depth++;
      if (source[end] === ")") depth--;
      end++;
    } while (depth > 0 && end < source.length);

    return source.slice(match.index, end);
  });

/** What a log call is given, without its text, property names and safe calls */
const loggedValues = (call: string): string =>
  call
    .replaceAll(
      /describe(?:Git)?(?:Error|Failure)\(\w+\)|(?:stackFrames|gitFailureReason)\(\w+\)/g,
      "",
    )
    .replaceAll(/`[^`]*`/g, (text) =>
      (text.match(/\$\{[^}]*\}/g) ?? []).join(" "),
    )
    .replaceAll(/"[^"]*"|\w+:/g, "")
    .replace(/^console\.\w+/, "");

/** Logs of an error whose text is this API's own, or only a developer reads */
const OWN_TEXT = new Set(["server.ts", "scripts/generateGraphqlSchema.ts"]);

test("no log is given a caught error, its message or what git wrote", async () => {
  const raw: string[] = [];
  let calls = 0;

  for await (const file of new Glob("**/*.ts").scan(SOURCE_ROOT)) {
    if (/\.test\.ts$|harness|^generated|^test\//.test(file)) continue;
    for (const call of consoleCalls(
      readFileSync(join(SOURCE_ROOT, file), "utf-8"),
    )) {
      calls++;
      // An alias (`result.error`) is a value of its own, not a caught error
      if (
        /(?<![.\w])(?:err|error|e|cause|stderr|chunk)\b/.test(
          loggedValues(call),
        )
      )
        raw.push(`${file}: ${call}`);
    }
  }

  expect(calls).toBeGreaterThan(100);
  expect(raw.filter((line) => !OWN_TEXT.has(line.split(":")[0] ?? ""))).toEqual(
    [],
  );
  expect(raw).toHaveLength(OWN_TEXT.size);
});
