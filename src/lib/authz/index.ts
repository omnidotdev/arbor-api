/**
 * Authorization module for Arbor.
 *
 * Provides functions for PostGraphile plugins to check permissions via PDP (Warden).
 *
 * IMPORTANT: This module is designed to be used via dynamic import inside
 * EXPORTABLE sideEffect callbacks. Do NOT import and pass functions directly
 * to EXPORTABLE as they reference native globals (fetch, AbortSignal) which
 * graphile-export cannot serialize.
 *
 * Usage in plugins:
 * ```ts
 * sideEffect([$input], async ([input]) => {
 *   const { checkPermission } = await import("lib/authz");
 *   const allowed = await checkPermission(...);
 * });
 * ```
 */

import { AUTHZ_API_URL, AUTHZ_SERVICE_KEY } from "lib/config/env.config";

/** Request timeout in milliseconds */
const REQUEST_TIMEOUT_MS = 5000;

/** Circuit breaker failure threshold before opening */
const CIRCUIT_BREAKER_THRESHOLD = 5;

/** Circuit breaker cooldown in milliseconds before half-open */
const CIRCUIT_BREAKER_COOLDOWN_MS = 30000;

/**
 * Circuit breaker for AuthZ PDP calls.
 * Fails closed (denies access) when circuit is open to prevent security bypass.
 * Every Warden client in Arbor wraps its calls in one, so an outage costs one
 * fast refusal instead of a timeout per request
 */
export class CircuitBreaker {
  private failures = 0;
  private state: "closed" | "open" | "half-open" = "closed";
  private lastFailure = 0;

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === "open") {
      if (Date.now() - this.lastFailure > CIRCUIT_BREAKER_COOLDOWN_MS) {
        this.state = "half-open";
      } else {
        throw new Error("AuthZ PDP unavailable - circuit open (fail-closed)");
      }
    }

    try {
      const result = await fn();
      this.reset();
      return result;
    } catch (error) {
      this.recordFailure();
      throw error;
    }
  }

  private reset(): void {
    this.failures = 0;
    this.state = "closed";
  }

  private recordFailure(): void {
    this.failures++;
    this.lastFailure = Date.now();

    if (this.failures >= CIRCUIT_BREAKER_THRESHOLD) {
      this.state = "open";
    }
  }
}

// Singleton circuit breaker instance for permission checks
const circuitBreaker = new CircuitBreaker();

/** Where Warden lives and the key Arbor presents to it */
export interface WardenCheckConfig {
  apiUrl: string | undefined;
  serviceKey: string | undefined;
  /** Seam for tests */
  fetchFn?: (input: string, init: RequestInit) => Promise<Response>;
}

const configuredWarden = (): WardenCheckConfig => ({
  apiUrl: AUTHZ_API_URL,
  serviceKey: AUTHZ_SERVICE_KEY,
});

/**
 * Ask Warden whether a user holds a relation on an object.
 *
 * The subject is the user's identity-provider id (the Gatekeeper `sub`), the id
 * Gatekeeper writes membership tuples under, never Arbor's local user id. Arbor
 * asks as itself with its service key: Warden refuses a request without
 * credentials, and only a service caller may ask about another user.
 *
 * Uses two-layer caching:
 * 1. Request-scoped cache (passed as parameter) - avoids duplicate calls within same request
 * 2. TTL cache (module-level) - avoids duplicate calls across requests
 *
 * NOTE: Import this function dynamically inside sideEffect callbacks to avoid
 * graphile-export serialization issues with native globals.
 * @returns Whether the relation holds, or null when Warden is not configured (no URL or no service key), so the caller picks its own fallback
 * @throws When Warden is unreachable, answers non-2xx or an unexpected body, or the circuit is open (fail closed)
 */
export async function checkPermission(
  subjectId: string,
  resourceType: string,
  resourceId: string,
  relation: string,
  requestCache?: Map<string, boolean>,
  {
    apiUrl,
    serviceKey,
    fetchFn = fetch,
  }: WardenCheckConfig = configuredWarden(),
): Promise<boolean | null> {
  if (!apiUrl || !serviceKey) return null;

  // Import cache functions inline to avoid circular dependencies
  const { buildPermissionCacheKey, getCachedPermission, setCachedPermission } =
    await import("./cache");

  const cacheKey = buildPermissionCacheKey(
    subjectId,
    resourceType,
    resourceId,
    relation,
  );

  // Layer 1: Check request-scoped cache first
  const requestCached = requestCache?.get(cacheKey);
  if (requestCached !== undefined) return requestCached;

  // Layer 2: Check TTL cache
  const cachedResult = getCachedPermission(cacheKey);
  if (cachedResult !== null) {
    // Also populate request cache for subsequent checks
    requestCache?.set(cacheKey, cachedResult);
    return cachedResult;
  }

  const allowed = await circuitBreaker.execute(async () => {
    const response = await fetchFn(`${apiUrl.replace(/\/$/, "")}/check`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-service-key": serviceKey,
      },
      body: JSON.stringify({
        user: `user:${subjectId}`,
        relation,
        object: `${resourceType}:${resourceId}`,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`AuthZ check failed: ${response.status}`);
    }

    const result = (await response.json()) as { allowed?: unknown };
    if (typeof result.allowed !== "boolean") {
      throw new Error("AuthZ check answered without a decision");
    }
    return result.allowed;
  });

  // Store in both caches
  requestCache?.set(cacheKey, allowed);
  setCachedPermission(cacheKey, allowed);

  return allowed;
}
