import { afterEach, expect, mock, spyOn, test } from "bun:test";

import { Elysia } from "elysia";

import errorHandler from "lib/errors/errorHandler";
import { rateLimit } from "lib/middleware/rateLimit";

afterEach(() => {
  mock.restore();
});

test("a rate limited request is still told so", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  const app = new Elysia()
    .use(errorHandler)
    .use(rateLimit({ max: 1, message: "Too many requests" }))
    .get("/", () => "ok");
  const ask = () => app.handle(new Request("http://test/"));

  expect((await ask()).status).toBe(200);

  const refused = await ask();
  expect([refused.status, await refused.text()]).toEqual([
    429,
    "Too many requests",
  ]);
  expect(refused.headers.get("retry-after")).toBeTruthy();
  expect(error).not.toHaveBeenCalled();
});
