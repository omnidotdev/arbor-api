import { AUTHZ_API_URL, AUTHZ_SERVICE_KEY } from "lib/config/env.config";

/** A workspace role, as the identity provider assigns it */
export type WorkspaceRole = "owner" | "admin" | "member";

/**
 * Workspace membership as the platform's authorization service (Warden) holds
 * it, read server-side with Arbor's service key.
 *
 * Gatekeeper writes every membership change to Warden as it happens (owner,
 * admin, or member tuples on `organization:<id>`), retries a write that
 * fails, and reconciles any drift, so Warden answers for a user who has not
 * signed in lately, which a session's claims cannot. Arbor asks it about
 * people who act with a personal access token
 */
export interface WorkspaceDirectory {
  /** Identity-provider ids of every workspace the user belongs to, at any role */
  workspacesOf(identityProviderId: string): Promise<string[]>;
  /** The user's highest role in each of the given workspaces */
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
}

/**
 * A directory backed by Warden, or null when Warden is not configured (the
 * service key lets Arbor ask about any user, which a user's own token could
 * not). Every failure (transport, a non-2xx answer, an unexpected body)
 * throws, so a caller never mistakes an outage for "a member of nothing"
 */
export const createWardenDirectory = ({
  apiUrl,
  serviceKey,
  fetchFn = fetch,
}: WardenDirectoryConfig): WorkspaceDirectory | null => {
  if (!apiUrl || !serviceKey) return null;

  const post = async (path: string, body: unknown): Promise<unknown> => {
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
  };

  return {
    workspacesOf: async (identityProviderId) => {
      const answer = (await post("/list-objects", {
        user: `user:${identityProviderId}`,
        relation: "member",
        type: "organization",
      })) as { ids?: unknown } | null;
      const ids = answer?.ids;
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
        throw new Error("Warden /list-objects answered an unexpected body");
      }
      return ids;
    },

    rolesIn: async (identityProviderId, workspaceIds) => {
      const roles = new Map<string, WorkspaceRole>();
      if (workspaceIds.length === 0) return roles;

      // Owner implies admin implies member in Warden's model, so two checks
      // per workspace place the user exactly
      const checks = workspaceIds.flatMap((workspaceId) =>
        (["owner", "admin"] as const).map((relation) => ({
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

      const allowed = (index: number) =>
        (results[index] as { allowed?: unknown } | undefined)?.allowed === true;
      workspaceIds.forEach((workspaceId, i) => {
        roles.set(
          workspaceId,
          allowed(2 * i) ? "owner" : allowed(2 * i + 1) ? "admin" : "member",
        );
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
