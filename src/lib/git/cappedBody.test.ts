import { describe, expect, test } from "bun:test";

import {
  BodyTooLargeError,
  cappedBody,
  declaresOverLimit,
  readCappedBuffer,
} from "./cappedBody";

const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  new Request("http://test/", { method: "POST", body, headers });

const streamOf = (...parts: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });

describe("declaresOverLimit", () => {
  test("refuses a declared length past the cap", () => {
    expect(declaresOverLimit(post("x", { "content-length": "11" }), 10)).toBe(
      true,
    );
    expect(declaresOverLimit(post("x", { "content-length": "10" }), 10)).toBe(
      false,
    );
  });

  test("leaves a chunked body (no length) to the streaming check", () => {
    expect(declaresOverLimit(post(streamOf(new Uint8Array(5))), 1)).toBe(false);
  });
});

describe("cappedBody", () => {
  test("streams a body within the cap", async () => {
    const body = cappedBody(
      post(streamOf(new Uint8Array(4), new Uint8Array(4))),
      8,
    );
    let total = 0;
    for await (const chunk of body.chunks) total += chunk.length;
    expect(total).toBe(8);
    expect(body.exceeded).toBe(false);
  });

  test("refuses a body once it passes the cap", async () => {
    const body = cappedBody(
      post(streamOf(new Uint8Array(4), new Uint8Array(5))),
      8,
    );
    const drain = async () => {
      for await (const _ of body.chunks) {
        // drain
      }
    };
    await expect(drain()).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(body.exceeded).toBe(true);
  });

  test("splits large chunks into data messages of at most 1 MiB", async () => {
    const body = cappedBody(
      post(streamOf(new Uint8Array(2.5 * 1024 * 1024))),
      10 * 1024 * 1024,
    );
    const sizes: number[] = [];
    for await (const chunk of body.chunks) sizes.push(chunk.length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1024 * 1024);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(2.5 * 1024 * 1024);
  });
});

describe("readCappedBuffer", () => {
  test("reads a small body and refuses an oversized one", async () => {
    expect((await readCappedBuffer(post("hello"), 10)).toString()).toBe(
      "hello",
    );
    await expect(
      readCappedBuffer(post("hello world"), 10),
    ).rejects.toBeInstanceOf(BodyTooLargeError);
  });
});
