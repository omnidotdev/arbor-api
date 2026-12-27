import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";

import {
  Server,
  ServerCredentials,
  loadPackageDefinition,
} from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";

import {
  LONG_DEADLINES_MS,
  UNARY_DEADLINE_MS,
  createDeadlineInterceptor,
  createGitServiceClient,
} from "./grpcClient";

import type { Client, ServiceDefinition } from "@grpc/grpc-js";

const SHORT_MS = 200;

const { service } = (
  loadPackageDefinition(
    loadSync(path.join(import.meta.dir, "proto", "arbor_git.proto")),
  ) as unknown as {
    arbor: { git: { v1: { GitService: { service: ServiceDefinition } } } };
  }
).arbor.git.v1.GitService;

const unaryMethods = Object.values(service)
  .filter((method) => !method.requestStream && !method.responseStream)
  .map((method) => method.path.slice(method.path.lastIndexOf("/") + 1));

/** Time each call was given, in milliseconds, as the backend saw it */
const allowed = new Map<string, number>();

/** A backend that accepts every call and never answers one */
const silent = new Server();
let address: string;

/** Call a method and resolve its gRPC error code */
const call = (client: Client, method: string) =>
  new Promise<number | undefined>((resolve) => {
    (
      client as unknown as Record<
        string,
        (request: unknown, done: (error: { code?: number }) => void) => void
      >
    )[method]?.({}, (error) => resolve(error?.code));
  });

beforeAll(async () => {
  silent.addService(
    service,
    Object.fromEntries(
      Object.entries(service).map(([key, { path }]) => [
        key,
        (request: { getDeadline: () => Date | number }) => {
          allowed.set(
            path.slice(path.lastIndexOf("/") + 1),
            Number(request.getDeadline()) - Date.now(),
          );
        },
      ]),
    ),
  );
  const port = await new Promise<number>((resolve, reject) =>
    silent.bindAsync(
      "127.0.0.1:0",
      ServerCredentials.createInsecure(),
      (error, bound) => (error ? reject(error) : resolve(bound)),
    ),
  );
  address = `127.0.0.1:${port}`;
});

afterAll(() => silent.forceShutdown());

describe("backend call deadlines", () => {
  test("every unary call fails once its time is up", async () => {
    const client = createGitServiceClient(
      address,
      createDeadlineInterceptor(SHORT_MS, {}),
    );
    const codes = await Promise.all(
      unaryMethods.map((method) => call(client, method)),
    );
    client.close();

    expect(unaryMethods.length).toBeGreaterThan(20);
    // DEADLINE_EXCEEDED
    expect(codes).toEqual(unaryMethods.map(() => 4));
  });

  test("the default client gives each call its own limit", async () => {
    const client = createGitServiceClient(address);
    allowed.clear();
    for (const method of unaryMethods) void call(client, method);
    while (allowed.size < unaryMethods.length) await Bun.sleep(10);
    client.close();

    expect(unaryMethods).toContain("CloneRepository");
    for (const method of unaryMethods) {
      const limit = LONG_DEADLINES_MS[method] ?? UNARY_DEADLINE_MS;
      expect(allowed.get(method)).toBeGreaterThan(limit - 5_000);
      expect(allowed.get(method)).toBeLessThanOrEqual(limit + 1_000);
    }
    for (const method of Object.keys(LONG_DEADLINES_MS))
      expect(unaryMethods).toContain(method);
  });

  test("a push is not cut off", async () => {
    const client = createGitServiceClient(
      address,
      createDeadlineInterceptor(SHORT_MS, {}),
    );
    const push = (
      client as unknown as {
        receivePack: () => {
          on: (event: string, handler: () => void) => void;
          write: (message: unknown) => void;
          cancel: () => void;
        };
      }
    ).receivePack();
    let failed = false;
    push.on("error", () => {
      failed = true;
    });
    push.write({ data: Buffer.from("x") });
    await Bun.sleep(SHORT_MS * 2);
    expect(failed).toBe(false);

    push.cancel();
    client.close();
  });
});
