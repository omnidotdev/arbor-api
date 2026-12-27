import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The server itself, started as it runs, with a failing route and a failing
 * GraphQL field added (see failingRoute.ts and failingField.ts): an unexpected
 * error answers one generic message, and the log says only what the error is
 */

const ORIGIN = "https://app.test";
const CARRIED = /private|secret-token|failed query/i;

const freePort = () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  return port;
};

describe("the server", () => {
  const reposPath = mkdtempSync(join(tmpdir(), "arbor-server-"));
  let server: Bun.Subprocess<"ignore", "pipe", "pipe">;
  let baseUrl: string;
  let internalUrl: string;
  let log = "";

  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream)
      log += decoder.decode(chunk, { stream: true });
  };

  beforeAll(async () => {
    server = Bun.spawn(
      [
        process.execPath,
        ...["withoutDatabase", "failingField", "failingRoute"].flatMap(
          (name) => ["--preload", `./src/test/util/${name}.ts`],
        ),
        "src/server.ts",
      ],
      {
        env: {
          ...process.env,
          NODE_ENV: "test",
          DATABASE_URL: "postgres://127.0.0.1:1/none",
          CORS_ALLOWED_ORIGINS: ORIGIN,
          AUTHZ_API_URL: "http://127.0.0.1:9",
          AUTHZ_SERVICE_KEY: "test-placeholder",
          GIT_REPOS_PATH: reposPath,
          PROTECT_ROUTES: "false",
          PORT: "0",
          // A port of its own: the two listeners must differ
          INTERNAL_PORT: String(freePort()),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    void collect(server.stdout);
    void collect(server.stderr);

    for (;;) {
      const url = /server running at (http:\/\/[^\s/]+)/.exec(log)?.[1];
      const internal = /running at (http:\/\/[^\s/]+)\/internal/.exec(log)?.[1];
      if (url && internal) {
        baseUrl = url;
        internalUrl = internal;
        return;
      }
      if (server.exitCode !== null) throw new Error(`Server exited: ${log}`);
      await Bun.sleep(50);
    }
  }, 60_000);

  afterAll(async () => {
    server?.kill("SIGKILL");
    await server?.exited;
    rmSync(reposPath, { recursive: true, force: true });
  });

  test.each([
    ["public", () => baseUrl],
    ["internal", () => internalUrl],
  ])(
    "answers and logs an unexpected error generically on the %s listener",
    async (name, url) => {
      const response = await fetch(`${url()}/test/fails/${name}-id`, {
        headers: { origin: ORIGIN },
      });

      expect({ status: response.status, body: await response.text() }).toEqual({
        status: 500,
        body: '{"error":"An error occurred"}',
      });
      if (name === "public")
        expect(response.headers.get("access-control-allow-origin")).toBe(
          ORIGIN,
        );

      while (!log.includes("[Error]")) await Bun.sleep(10);
      expect(log).toContain("[Error] GET /test/fails/:id: Error\n");
      expect(log).not.toMatch(CARRIED);
    },
  );

  test("leaves its other answers as they are", async () => {
    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);

    const unknown = await fetch(`${baseUrl}/no-such-route`);
    expect([unknown.status, await unknown.text()]).toEqual([404, "NOT_FOUND"]);

    expect((await fetch(`${baseUrl}/internal/anything`)).status).toBe(404);
  });

  test("logs a masked GraphQL error without its message", async () => {
    const response = await fetch(`${baseUrl}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ testFails }" }),
    });
    const body = await response.text();

    expect(body).toContain("Unexpected error.");
    expect(body).not.toMatch(CARRIED);

    while (!log.includes("failingField.ts")) await Bun.sleep(10);
    expect(log).not.toMatch(CARRIED);
  });
});
