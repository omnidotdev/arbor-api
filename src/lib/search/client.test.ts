import { expect, test } from "bun:test";

/** Runs in its own process: the client is built once, from the environment */
const SCRIPT = `
const server = Bun.serve({ port: 0, idleTimeout: 60, fetch: () => new Promise(() => {}) });
process.env.MEILISEARCH_URL = "http://localhost:" + server.port;
process.env.MEILISEARCH_MASTER_KEY = "test";
const { search } = await import("lib/search/client");
const start = Date.now();
const failed = await search.client.health().then(() => false, () => true);
console.log("RESULT " + JSON.stringify({ failed, ms: Date.now() - start }));
process.exit(0);
`;

test("a search server that never answers is given up on", async () => {
  const child = Bun.spawn([process.execPath, "-e", SCRIPT], {
    env: process.env,
    stderr: "inherit",
  });
  const output = await new Response(child.stdout).text();
  const result = JSON.parse(output.match(/RESULT (.*)/)?.[1] ?? "{}");

  expect(result.failed).toBe(true);
  expect(result.ms).toBeLessThan(15_000);
}, 25_000);
