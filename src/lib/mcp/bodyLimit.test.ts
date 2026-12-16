import { describe, expect, test } from "bun:test";

import { MCP_MAX_BODY_BYTES, readRequestWithin } from "./bodyLimit";

const URL_ = "http://localhost/mcp";

/** A body streamed in chunks with no declared length */
const chunked = (sizes: number[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const size of sizes) controller.enqueue(new Uint8Array(size));
      controller.close();
    },
  });

describe("readRequestWithin", () => {
  test("keeps a body at or under the limit, readable again", async () => {
    const read = await readRequestWithin(
      new Request(URL_, { method: "POST", body: '{"a":1}' }),
      7,
    );
    expect(await read?.json()).toEqual({ a: 1 });
  });

  test("refuses a declared length over the limit without reading", async () => {
    const request = new Request(URL_, {
      method: "POST",
      headers: { "content-length": "11" },
      body: chunked([11]),
      duplex: "half",
    } as RequestInit);
    expect(await readRequestWithin(request, 10)).toBeNull();
    expect(request.bodyUsed).toBe(false);
  });

  test("the limit leaves room for the largest commit_files call", () => {
    // 3 MiB of content is 4 MiB as base64
    expect(MCP_MAX_BODY_BYTES).toBeGreaterThan(4 * 1024 * 1024);
  });

  test("refuses an undeclared body once it passes the limit", async () => {
    const request = new Request(URL_, {
      method: "POST",
      body: chunked([6, 6]),
      duplex: "half",
    } as RequestInit);
    expect(await readRequestWithin(request, 10)).toBeNull();
  });
});
