import { matchesAnyGlob } from "lib/auth/refPathMatch";
import { grantableProductFor } from "lib/auth/serviceUsers";
import { scopeAllowsRef } from "lib/auth/tokenScope";
import { dbPool } from "lib/db/db";
import { findActiveProductGrant } from "lib/productGrant/grantAccess";

import type {
  McpServer,
  RegisteredTool,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpCaller } from "./auth";

/**
 * What a granted product may change over MCP.
 *
 * A product works in a repository it was granted: it commits to its own
 * branches, opens pull requests from them, and moves its own stacks and pull
 * requests along. Every other write tool is switched off for it, and the ones
 * it keeps act only on what it authored and on branches inside its grant
 */

/** The write tools a granted product keeps; every other write tool is off */
const PRODUCT_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "commit_files",
  "create_pull_request",
  "close_pull_request",
  "comment_on_pull_request",
  "create_stack",
  "create_change",
  "merge_change",
]);

/** Refusal for a product acting on something it did not author */
export const NOT_PRODUCT_AUTHORED_MESSAGE =
  "A connected product may act only on its own pull requests and stacks";

/** Refusal for a product naming a branch outside its grant */
export const OUTSIDE_PRODUCT_BRANCHES_MESSAGE =
  "A connected product may use only its own branches";

type RegisterTool = (
  name: string,
  config: { annotations?: { readOnlyHint?: boolean } },
  callback: unknown,
) => RegisteredTool;

/**
 * For a granted product, switch off (unlisted and uncallable) every write tool
 * outside `PRODUCT_WRITE_TOOLS` as the server registers it. Read-only tools
 * and every other caller are left alone. Call before registering any tool
 */
export const confineProductTools = (
  server: McpServer,
  caller: Pick<McpCaller, "user">,
): void => {
  if (!grantableProductFor(caller.user)) return;

  const register = server.registerTool.bind(server) as RegisterTool;
  const confined: RegisterTool = (name, config, callback) => {
    const tool = register(name, config, callback);
    if (
      config.annotations?.readOnlyHint !== true &&
      !PRODUCT_WRITE_TOOLS.has(name)
    )
      tool.disable();
    return tool;
  };
  (server as unknown as { registerTool: RegisterTool }).registerTool = confined;
};

/**
 * Whether a granted product may name a branch: inside its active grant's refs
 * and its credential's. `ref` is the full ref (`refs/heads/halcyon/x`)
 */
export const productMayUseRef = async (
  caller: Pick<McpCaller, "user" | "scope">,
  repositoryId: string,
  ref: string,
): Promise<boolean> => {
  const grant = await findActiveProductGrant(
    dbPool,
    repositoryId,
    caller.user.id,
  );
  return (
    grant !== null &&
    matchesAnyGlob(grant.refPatterns, ref) &&
    scopeAllowsRef(caller.scope, repositoryId, ref)
  );
};
