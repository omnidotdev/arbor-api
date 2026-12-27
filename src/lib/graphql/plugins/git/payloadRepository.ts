import { lambda } from "postgraphile/grafast";

import type { ExecutableStep } from "postgraphile/grafast";

/** The part of the schema build that knows the database tables */
interface BuildWithResources {
  input: { pgRegistry: { pgResources: Record<string, any> } };
}

/**
 * Plan for a mutation payload's `repository`, whose result carries the row as
 * `repository`.
 *
 * `Repository` is a table type, so its fields plan against a database row and
 * not against the plain object a mutation returns. The row is selected again by
 * its id, which also applies the read rules every other path to it has
 */
export const payloadRepository = (build: BuildWithResources) => {
  const repositoryResource = build.input.pgRegistry.pgResources.repository;
  // Fail at boot rather than when the first query selects it
  if (!repositoryResource) {
    throw new Error("Mutation payloads require the repository pg resource");
  }

  return ($payload: ExecutableStep) =>
    repositoryResource.get({
      id: lambda(
        $payload,
        (payload) =>
          (payload as { repository?: { id: string } | null } | null)?.repository
            ?.id ?? null,
      ),
    });
};
