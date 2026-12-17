import { describe, expect, test } from "bun:test";
import path from "node:path";

import {
  Server,
  ServerCredentials,
  loadPackageDefinition,
} from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";

import {
  MAX_COMMIT_FILES,
  MAX_COMMIT_FILE_BYTES,
  MAX_COMMIT_TOTAL_BYTES,
} from "./commitFiles";
import {
  CHANNEL_OPTIONS,
  MAX_GRPC_SEND_BYTES,
  checkArborGitHealth,
  commitFilesViaBackend,
  createGitServiceClient,
  getArborGitClient,
  isArborGitEnabled,
  receivePackViaBackend,
} from "./grpcClient";

import type { Client } from "@grpc/grpc-js";
import type { ScopeBounds } from "./receivePackGuard";

/** A ReceivePack stream stub that captures the init message and ends immediately. */
const captureInit = () => {
  let init: Record<string, unknown> | undefined;
  const handlers: Record<string, (arg: unknown) => void> = {};
  const client = {
    receivePack: () => ({
      write: (message: unknown) => {
        const asInit = (message as { init?: Record<string, unknown> }).init;
        if (asInit) init = asInit;
      },
      end: () => handlers.end?.(undefined),
      on: (event: string, handler: (arg: unknown) => void) => {
        handlers[event] = handler;
      },
    }),
  } as unknown as Client;
  return { client, getInit: () => init };
};

/**
 * Boot grpcClient in a fresh process with the given backend env (the gate reads
 * env at import, so it cannot be flipped inside this one), run `initArborGitBackend`,
 * and report the resulting routing decision
 */
const bootGateWith = async (env: Record<string, string>) => {
  const script = `
    const m = await import(${JSON.stringify(`${import.meta.dir}/grpcClient.ts`)});
    await m.initArborGitBackend();
    console.log(JSON.stringify({
      enabled: m.isArborGitEnabled(),
      hasClient: m.getArborGitClient() !== null,
    }));
    process.exit(0);
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], {
    cwd: `${import.meta.dir}/../../..`,
    env: { ...process.env, USE_ARBOR_GIT: "", GIT_SERVICE_URL: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  const last = out.trim().split("\n").at(-1) ?? "";
  return JSON.parse(last) as { enabled: boolean; hasClient: boolean };
};

describe("arbor-git backend gate", () => {
  test("is off without the flag, so the in-process path is used", () => {
    // the suite runs without USE_ARBOR_GIT
    expect(isArborGitEnabled()).toBe(false);
    expect(getArborGitClient()).toBeNull();
  });

  test("stays on when the backend is unreachable at boot (no latched in-process fallback)", async () => {
    // regression: a boot-time health check that lost the race against arbor-git
    // starting used to latch arbor-api onto the stale local copies for the
    // whole process lifetime
    const gate = await bootGateWith({
      USE_ARBOR_GIT: "true",
      GIT_SERVICE_URL: "127.0.0.1:1",
    });
    expect(gate).toEqual({ enabled: true, hasClient: true });
  }, 15_000);

  test("needs a service URL as well as the flag", async () => {
    const gate = await bootGateWith({ USE_ARBOR_GIT: "true" });
    expect(gate).toEqual({ enabled: false, hasClient: false });
  }, 15_000);
});

describe("checkArborGitHealth", () => {
  test("reports unhealthy for an unreachable service rather than hanging or throwing", async () => {
    // nothing is listening on this port; the health check must resolve false
    // rather than hang or throw
    const client = createGitServiceClient("127.0.0.1:1");
    const healthy = await checkArborGitHealth(client, 500);
    expect(healthy).toBe(false);
    client.close();
  });
});

describe("receivePackViaBackend confinement mapping", () => {
  // The token's bounds must reach arbor-git in the ReceivePack init, since the
  // backend enforces them there. The enforcement itself is proven end to end in
  // arbor-git's confined_push integration test; here we assert the wire mapping.

  test("a ref-confined token sends its patterns and leaves paths unconfined", async () => {
    const { client, getInit } = captureInit();
    const bounds: ScopeBounds = {
      refPatterns: ["refs/heads/agent/*"],
      pathPatterns: null,
    };

    await receivePackViaBackend(
      client,
      "o",
      "r",
      "u",
      Buffer.from("x"),
      bounds,
    );

    const init = getInit();
    expect(init?.refConfined).toBe(true);
    expect(init?.refPatterns).toEqual(["refs/heads/agent/*"]);
    expect(init?.pathConfined).toBe(false);
    expect(init?.pathPatterns).toEqual([]);
  });

  test("an unconfined push marks both dimensions unconfined", async () => {
    const { client, getInit } = captureInit();

    await receivePackViaBackend(client, "o", "r", "u", Buffer.from("x"), null);

    const init = getInit();
    expect(init?.refConfined).toBe(false);
    expect(init?.pathConfined).toBe(false);
    expect(init?.refPatterns).toEqual([]);
    expect(init?.pathPatterns).toEqual([]);
  });

  test("carries the repository's protected-branch patterns in the init", async () => {
    const { client, getInit } = captureInit();

    await receivePackViaBackend(client, "o", "r", "u", Buffer.from("x"), null, [
      "main",
      "release/*",
    ]);

    const init = getInit();
    // protection travels independently of token confinement
    expect(init?.refConfined).toBe(false);
    expect(init?.protectedRefPatterns).toEqual(["main", "release/*"]);
  });

  test("an empty pattern list still confines (fails closed)", async () => {
    const { client, getInit } = captureInit();
    const bounds: ScopeBounds = { refPatterns: [], pathPatterns: ["src/**"] };

    await receivePackViaBackend(
      client,
      "o",
      "r",
      "u",
      Buffer.from("x"),
      bounds,
    );

    const init = getInit();
    // an empty ref list is still confined: the backend matches nothing, so a
    // token narrowed to zero refs cannot push anywhere
    expect(init?.refConfined).toBe(true);
    expect(init?.refPatterns).toEqual([]);
    expect(init?.pathConfined).toBe(true);
    expect(init?.pathPatterns).toEqual(["src/**"]);
  });
});

describe("commitFilesViaBackend message size", () => {
  test("sends at the limit arbor-git decodes", () => {
    // arbor-git's MAX_GRPC_MESSAGE_BYTES
    expect(MAX_GRPC_SEND_BYTES).toBe(32 * 1024 * 1024);
    expect(CHANNEL_OPTIONS["grpc.max_send_message_length"]).toBe(
      MAX_GRPC_SEND_BYTES,
    );
  });

  test("the largest commit reaches a server at arbor-git's limit", async () => {
    // A stand-in for arbor-git over the same proto, receiving at its limit
    const definition = loadSync(
      path.join(import.meta.dir, "proto", "arbor_git.proto"),
      {
        keepCase: false,
        longs: String,
        enums: String,
        defaults: true,
        oneofs: true,
      },
    );
    const pkg = loadPackageDefinition(definition) as unknown as {
      arbor: {
        git: {
          v1: { GitService: { service: Parameters<Server["addService"]>[0] } };
        };
      };
    };
    let received = { files: 0, bytes: 0 };
    const server = new Server({
      "grpc.max_receive_message_length": MAX_GRPC_SEND_BYTES,
    });
    server.addService(pkg.arbor.git.v1.GitService.service, {
      commitFiles: (
        call: { request: { files: Array<{ content?: Buffer }> } },
        callback: (error: null, response: unknown) => void,
      ) => {
        received = {
          files: call.request.files.length,
          bytes: call.request.files.reduce(
            (sum, file) => sum + (file.content?.length ?? 0),
            0,
          ),
        };
        callback(null, { status: "committed", commitOid: "c".repeat(40) });
      },
    });
    const port = await new Promise<number>((resolve, reject) =>
      server.bindAsync(
        "127.0.0.1:0",
        ServerCredentials.createInsecure(),
        (error, bound) => (error ? reject(error) : resolve(bound)),
      ),
    );

    const client = createGitServiceClient(`127.0.0.1:${port}`);
    try {
      // Every byte of content and every other file at the longest path
      const result = await commitFilesViaBackend(client, "o", "r", {
        branch: "halcyon/site/abcd1234",
        parentOid: "a".repeat(40),
        expectedRefOid: null,
        message: "Update dependencies",
        author: { name: "Halcyon", email: "halcyon@example.test" },
        files: [
          {
            path: "package-lock.json",
            content: Buffer.alloc(MAX_COMMIT_FILE_BYTES),
          },
          {
            path: "rest.bin",
            content: Buffer.alloc(
              MAX_COMMIT_TOTAL_BYTES -
                MAX_COMMIT_FILE_BYTES -
                (MAX_COMMIT_FILES - 2),
            ),
          },
          ...Array.from({ length: MAX_COMMIT_FILES - 2 }, (_, i) => ({
            path: `long/${i}/${"p".repeat(4096 - `long/${i}/`.length)}`,
            content: Buffer.from("x"),
          })),
        ],
      });

      expect(result.status).toBe("committed");
      expect(received).toEqual({
        files: MAX_COMMIT_FILES,
        bytes: MAX_COMMIT_TOTAL_BYTES,
      });
    } finally {
      client.close();
      server.forceShutdown();
    }
  });
});
