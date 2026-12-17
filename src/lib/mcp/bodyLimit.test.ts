import { describe, expect, test } from "bun:test";

import {
  MAX_COMMIT_FILES,
  MAX_COMMIT_FILE_BYTES,
  MAX_COMMIT_TOTAL_BYTES,
} from "lib/git/commitFiles";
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
    // Every byte of content as base64 (a full-size file and the rest of the
    // total) and every other file at the longest path allowed
    const files = [
      {
        path: "package-lock.json",
        content: Buffer.alloc(MAX_COMMIT_FILE_BYTES).toString("base64"),
        encoding: "base64",
      },
      {
        path: "rest.bin",
        content: Buffer.alloc(
          MAX_COMMIT_TOTAL_BYTES -
            MAX_COMMIT_FILE_BYTES -
            (MAX_COMMIT_FILES - 2),
        ).toString("base64"),
        encoding: "base64",
      },
      ...Array.from({ length: MAX_COMMIT_FILES - 2 }, (_, i) => ({
        path: `long/${i}/${"p".repeat(4096 - `long/${i}/`.length)}`,
        content: "x",
      })),
    ];
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "commit_files",
        arguments: {
          owner: "acme",
          repo: "site",
          branch: "halcyon/site/abcd1234",
          baseSha: "a".repeat(40),
          message: "Update dependencies",
          files,
        },
      },
    });
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MCP_MAX_BODY_BYTES);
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
