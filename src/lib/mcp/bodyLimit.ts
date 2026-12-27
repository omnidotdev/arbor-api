/**
 * Largest MCP request body, in bytes (40 MiB). The largest tool call,
 * `commit_files` at its 24 MiB content cap, is 32 MiB once base64 encoded
 * (a 16 MiB file alone is about 21.4 MiB); this leaves room for its paths,
 * JSON escaping of utf8 content and the envelope while keeping one request
 * from holding much more than that in memory. Only an authenticated caller
 * gets this far (see `mcp.routes.ts`)
 */
export const MCP_MAX_BODY_BYTES = 40 * 1024 * 1024;

/**
 * The request with its body read into memory, or null when the body (declared
 * or actual) is larger than `maxBytes`. Reading stops at the limit, so an
 * oversized or chunked body is never buffered whole
 */
export const readRequestWithin = async (
  request: Request,
  maxBytes: number,
): Promise<Request | null> => {
  const declared = Number(request.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return request;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }

  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, {
    method: request.method,
    headers,
    body: Buffer.concat(chunks),
  });
};
