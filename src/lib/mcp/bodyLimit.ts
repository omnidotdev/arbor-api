/**
 * Largest MCP request body, in bytes. The largest tool call, `commit_files`
 * at its 3 MiB content cap, is about 4 MiB once base64 encoded; this leaves
 * room for JSON escaping and the envelope while keeping one request from
 * holding much more than that in memory
 */
export const MCP_MAX_BODY_BYTES = 8 * 1024 * 1024;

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
