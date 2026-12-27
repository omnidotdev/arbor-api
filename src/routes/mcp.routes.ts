import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Elysia } from "elysia";

import { AuthUnavailableError } from "lib/auth/authUnavailable";
import describeError from "lib/logging/describeError";
import { resolveMcpCaller } from "lib/mcp/auth";
import { MCP_MAX_BODY_BYTES, readRequestWithin } from "lib/mcp/bodyLimit";
import { createArborMcpServer } from "lib/mcp/server";

/** JSON-RPC error code for an unauthorized request (mirrors HTTP 401) */
const JSONRPC_UNAUTHORIZED = -32001;

/** JSON-RPC error code for a caller who cannot be checked now (HTTP 503) */
const JSONRPC_UNAVAILABLE = -32002;

/** JSON-RPC error code for a request that cannot be read */
const JSONRPC_INVALID_REQUEST = -32600;

/**
 * Build a JSON-RPC error Response for a request that cannot be served before it
 * reaches the MCP server (e.g. missing credentials). The body is a valid
 * JSON-RPC error object with a null id, and no internal detail is leaked.
 */
const jsonRpcError = (
  status: number,
  code: number,
  message: string,
): Response =>
  new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }),
    { status, headers: { "content-type": "application/json" } },
  );

/**
 * Handle a single MCP request over Streamable HTTP.
 *
 * Stateless: a fresh McpServer and transport are created per request (no session
 * management), so concurrent callers never share state and the resolved caller
 * is captured directly in each tool closure. Every request is authenticated
 * via its bearer token (headers only) before its body is read, so an
 * unauthenticated caller never gets one buffered; unauthenticated requests are
 * rejected with a JSON-RPC error. A body over `MCP_MAX_BODY_BYTES` is refused
 * without being read whole.
 */
const handleMcpRequest = async (incoming: Request): Promise<Response> => {
  try {
    const caller = await resolveMcpCaller(incoming);

    if (!caller) {
      return jsonRpcError(401, JSONRPC_UNAUTHORIZED, "Authentication required");
    }

    const request = await readRequestWithin(incoming, MCP_MAX_BODY_BYTES);
    if (!request)
      return jsonRpcError(413, JSONRPC_INVALID_REQUEST, "Request too large");

    const server = createArborMcpServer(caller);

    // Stateless request/response: sessionIdGenerator undefined disables session
    // management, enableJsonResponse returns a plain JSON body instead of an SSE
    // stream, which is the simplest correct shape for one-shot tool calls
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    // Release the per-request server once the underlying transport closes
    transport.onclose = () => {
      void server.close();
    };

    await server.connect(transport);

    return await transport.handleRequest(request);
  } catch (err) {
    if (err instanceof AuthUnavailableError)
      return jsonRpcError(503, JSONRPC_UNAVAILABLE, err.message);
    // Never surface internals; log server-side and return a generic error
    console.error("[MCP] Request handling failed:", describeError(err));
    return jsonRpcError(500, -32603, "Internal error");
  }
};

/**
 * Model Context Protocol routes.
 *
 * Exposes the Arbor forge to AI agents over the MCP Streamable HTTP transport at
 * `/mcp`. POST carries JSON-RPC messages; GET and DELETE are wired so the
 * transport can answer stateless clients correctly (405/JSON-RPC as applicable).
 */
const mcpRoutes = new Elysia()
  .post("/mcp", ({ request }) => handleMcpRequest(request))
  .get("/mcp", ({ request }) => handleMcpRequest(request))
  .delete("/mcp", ({ request }) => handleMcpRequest(request));

export default mcpRoutes;
