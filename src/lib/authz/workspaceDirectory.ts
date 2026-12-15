import { CircuitBreaker } from "lib/authz";
import { AUTHZ_API_URL, AUTHZ_SERVICE_KEY } from "lib/config/env.config";

/** A workspace role, as the identity provider assigns it */
export type WorkspaceRole = "owner" | "admin" | "member";

/**
 * Workspace membership as the platform's authorization service (Warden) holds
 * it, read server-side with Arbor's service key.
 *
 * Gatekeeper writes every membership change to Warden as it happens (owner,
 * admin, or member tuples on `organization:<id>`) and retries a write that
 * fails, so Warden usually answers for a user who has not signed in lately,
 * which a session's claims cannot. It is not authoritative: a removal whose
 * tuple delete exhausted its retries leaves the old tuple behind. So Arbor only
 * asks it about memberships it already holds, to drop or narrow them, never to
 * grant one
 */
export interface WorkspaceDirectory {
  /**
   * The user's highest role in each of the given workspaces they belong to.
   * A workspace they do not belong to is absent from the map. Every answer is
   * an exact check per workspace, never a list that could come back cut short
   */
  rolesIn(
    identityProviderId: string,
    workspaceIds: string[],
  ): Promise<Map<string, WorkspaceRole>>;
}

/** Longest Warden may take to answer before the lookup gives up */
const REQUEST_TIMEOUT_MS = 2000;

interface WardenDirectoryConfig {
  apiUrl: string | undefined;
  serviceKey: string | undefined;
  /** Seam for tests */
  fetchFn?: (input: string, init: RequestInit) => Promise<Response>;
  /** Trips after repeated failures; one per directory unless shared */
  breaker?: CircuitBreaker;
}

/**
 * A directory backed by Warden, or null when Warden is not configured (the
 * service key lets Arbor ask about any user, which a user's own token could
 * not). Every failure (transport, a non-2xx answer, an unexpected body, an
 * open circuit) throws, so a caller never mistakes an outage for "a member of
 * nothing"
 */
export const createWardenDirectory = ({
  apiUrl,
  serviceKey,
  fetchFn = fetch,
  breaker = new CircuitBreaker(),
}: WardenDirectoryConfig): WorkspaceDirectory | null => {
  if (!apiUrl || !serviceKey) return null;

  const post = (path: string, body: unknown): Promise<unknown> =>
    breaker.execute(async () => {
      const response = await fetchFn(`${apiUrl.replace(/\/$/, "")}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-service-key": serviceKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`Warden ${path} answered ${response.status}`);
      }
      return response.json();
    });

  return {
    rolesIn: async (identityProviderId, workspaceIds) => {
      const roles = new Map<string, WorkspaceRole>();
      if (workspaceIds.length === 0) return roles;

      // Owner implies admin implies member in Warden's model, so three checks
      // per workspace place the user exactly, outside it included
      const relations = ["owner", "admin", "member"] as const;
      const checks = workspaceIds.flatMap((workspaceId) =>
        relations.map((relation) => ({
          user: `user:${identityProviderId}`,
          relation,
          object: `organization:${workspaceId}`,
        })),
      );
      const answer = (await post("/check/batch", { checks })) as {
        results?: unknown;
      } | null;
      const results = answer?.results;
      if (!Array.isArray(results) || results.length !== checks.length) {
        throw new Error("Warden /check/batch answered an unexpected body");
      }

      // Every check must carry a decision: a missing one is an error, never
      // a "no"
      const decisions = results.map((result) => {
        const allowed = (result as { allowed?: unknown } | null)?.allowed;
        if (typeof allowed !== "boolean") {
          throw new Error("Warden /check/batch answered without a decision");
        }
        return allowed;
      });

      workspaceIds.forEach((workspaceId, i) => {
        const role = relations.find(
          (_relation, offset) => decisions[relations.length * i + offset],
        );
        if (role) roles.set(workspaceId, role);
      });
      return roles;
    },
  };
};

/** This deployment's directory, or null where Warden is not configured */
export const workspaceDirectory = createWardenDirectory({
  apiUrl: AUTHZ_API_URL,
  serviceKey: AUTHZ_SERVICE_KEY,
});
