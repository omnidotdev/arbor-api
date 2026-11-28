/** Largest data message written to the backend stream (well under gRPC's 4 MiB default) */
const MAX_CHUNK_BYTES = 1024 * 1024;

/** A request body that is read lazily and refused past a byte cap */
export interface CappedBody {
  /** The body as chunks of at most 1 MiB, throwing once the cap is passed */
  chunks: AsyncIterable<Buffer>;
  /** True once the body was refused for passing the cap */
  readonly exceeded: boolean;
}

/** Thrown by a capped body that passes its cap */
export class BodyTooLargeError extends Error {
  constructor() {
    super("request body exceeds the size limit");
    this.name = "BodyTooLargeError";
  }
}

/**
 * Whether a request's declared `content-length` already passes `maxBytes`, so
 * it can be refused before any of the body is read. A missing length (a
 * chunked push) is checked while streaming instead
 */
export const declaresOverLimit = (
  request: Request,
  maxBytes: number,
): boolean => {
  const length = Number(request.headers.get("content-length"));
  return Number.isFinite(length) && length > maxBytes;
};

/**
 * Stream a request body without buffering it, refusing it as soon as more than
 * `maxBytes` have arrived. Memory stays bounded by one chunk whatever the
 * client sends
 */
export const cappedBody = (request: Request, maxBytes: number): CappedBody => {
  let exceeded = false;

  async function* read(): AsyncGenerator<Buffer> {
    if (!request.body) return;

    let total = 0;
    for await (const chunk of request.body) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        exceeded = true;
        throw new BodyTooLargeError();
      }

      const buffer = Buffer.from(
        chunk.buffer,
        chunk.byteOffset,
        chunk.byteLength,
      );
      for (let offset = 0; offset < buffer.length; offset += MAX_CHUNK_BYTES)
        yield buffer.subarray(offset, offset + MAX_CHUNK_BYTES);
    }
  }

  return {
    chunks: read(),
    get exceeded() {
      return exceeded;
    },
  };
};

/**
 * Read a small request body fully, refusing it past `maxBytes`. For bodies that
 * are expected to be small (a fetch negotiation), never a push
 */
export const readCappedBuffer = async (
  request: Request,
  maxBytes: number,
): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for await (const chunk of cappedBody(request, maxBytes).chunks)
    parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
};
