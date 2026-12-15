import { describe, expect, spyOn, test } from "bun:test";

import { Elysia } from "elysia";

import {
  createInternalApp,
  createInternalRoutes,
  refuseInternalRoutes,
} from "./internal.routes";

import type {
  MintRepositoryReadTokenResult,
  ReadTokenMinter,
  RepositoryReadTokenErrorCode,
} from "lib/auth/repositoryReadToken";
import type { InternalRouteDeps } from "./internal.routes";

/**
 * The read-token route's HTTP contract: who reaches the mint, what it is
 * given, and the status each outcome answers with. The mint itself is
 * covered in `lib/auth/repositoryReadToken.test.ts`
 */

const caller: ReadTokenMinter = {
  user: { id: "token-minter-row", identityProviderId: "minter-sub" },
  scope: { permission: "read", repositories: null },
};

const URL_BASE = "http://localhost/internal/repositories";

const post = (
  deps: InternalRouteDeps,
  {
    path = "publisher/site-demo.git",
    body = JSON.stringify({ organizationId: "idp-ws-1", ttlSeconds: 3600 }),
    authorization = "Bearer arbor_pat_service",
  }: { path?: string; body?: string; authorization?: string | null } = {},
) =>
  createInternalRoutes(deps).handle(
    new Request(`${URL_BASE}/${path}/read-tokens`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authorization ? { authorization } : {}),
      },
      body,
    }),
  );

const minted: MintRepositoryReadTokenResult = {
  token: "arbor_pat_minted",
  expiresAt: "2026-12-15T05:00:00.000Z",
  error: null,
};

const refused = (
  code: RepositoryReadTokenErrorCode,
  reason = `cause of ${code}`,
): MintRepositoryReadTokenResult => ({
  token: null,
  expiresAt: null,
  error: { code, message: `refused: ${code}`, reason },
});

describe("POST /internal/repositories/:owner/:repo/read-tokens", () => {
  test("returns the minted token and its expiry, never cached", async () => {
    const calls: unknown[] = [];
    const response = await post({
      authenticate: async () => caller,
      mint: async (args) => {
        calls.push(args);
        return minted;
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      token: "arbor_pat_minted",
      expiresAt: "2026-12-15T05:00:00.000Z",
    });
    // the path segments and body fields reach the mint as sent
    expect(calls).toEqual([
      {
        caller,
        owner: "publisher",
        repo: "site-demo.git",
        organizationId: "idp-ws-1",
        ttlSeconds: 3600,
      },
    ]);
  });

  test("refuses an unauthenticated caller before reading the body", async () => {
    let minted = false;
    const response = await post(
      {
        authenticate: async () => null,
        mint: async () => {
          minted = true;
          return refused("BAD_USER_INPUT");
        },
      },
      { body: "not json" },
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
    expect(await response.json()).toEqual({
      error: "Invalid service credentials",
      code: "UNAUTHENTICATED",
    });
    expect(minted).toBe(false);
  });

  test("refuses a body that is not a JSON object", async () => {
    for (const body of ["not json", "[1,2]", "null", ""]) {
      const response = await post(
        { authenticate: async () => caller, mint: async () => minted },
        { body },
      );
      expect(response.status).toBe(400);
      expect((await response.json()).code).toBe("BAD_USER_INPUT");
    }
  });

  test("maps each refusal to its status and code", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const expected: Array<[RepositoryReadTokenErrorCode, number]> = [
      ["UNAUTHENTICATED", 401],
      ["BAD_USER_INPUT", 400],
      ["NOT_FOUND", 404],
    ];

    try {
      for (const [code, status] of expected) {
        const response = await post({
          authenticate: async () => caller,
          mint: async () => refused(code),
        });
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({
          error: `refused: ${code}`,
          code,
        });
      }
    } finally {
      warn.mockRestore();
    }
  });

  test("logs why a mint was refused, and never says so in the response", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    try {
      const responses = [];
      for (const reason of [
        "no repository at this path",
        "repository is in another workspace",
      ]) {
        const response = await post({
          authenticate: async () => caller,
          mint: async () => refused("NOT_FOUND", reason),
        });
        responses.push({
          status: response.status,
          body: await response.json(),
        });
      }

      // a missing repository and one in another workspace look the same
      expect(responses[0]).toEqual(responses[1]);
      expect(JSON.stringify(responses)).not.toContain("workspace");

      const logged = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(logged).toEqual([
        expect.objectContaining({
          type: "read_token_refused",
          code: "NOT_FOUND",
          reason: "no repository at this path",
          owner: "publisher",
          repo: "site-demo.git",
          organizationId: "idp-ws-1",
        }),
        expect.objectContaining({
          reason: "repository is in another workspace",
        }),
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  test("answers a failure with a retryable status and no detail", async () => {
    const response = await post({
      authenticate: async () => caller,
      mint: async () => {
        throw new Error("connection to 10.0.0.5 refused");
      },
    });

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.code).toBe("UNAVAILABLE");
    expect(JSON.stringify(body)).not.toContain("10.0.0.5");
  });

  test("an authentication failure is retryable too, not a 401", async () => {
    const response = await post({
      authenticate: async () => {
        throw new Error("database unreachable");
      },
      mint: async () => minted,
    });

    expect(response.status).toBe(503);
  });

  test("accepts only a bearer personal access token by default", async () => {
    let minted = false;
    const deps: InternalRouteDeps = {
      mint: async () => {
        minted = true;
        return refused("UNAUTHENTICATED");
      },
    };

    // none of these reach a token lookup: no scheme, a session-style token,
    // or a token sent as Basic credentials
    for (const authorization of [
      null,
      "Bearer eyJhbGciOi.session.jwt",
      `Basic ${Buffer.from("x:arbor_pat_service").toString("base64")}`,
    ]) {
      const response = await post(deps, { authorization });
      expect(response.status).toBe(401);
    }
    expect(minted).toBe(false);
  });
});

/** The slice of an Elysia app a test serves */
interface Listenable {
  listen(options: { port: number; hostname: string }): {
    server: { port?: number } | null;
    stop(): Promise<unknown>;
  };
}

/** Serve an app on a free loopback port for one test, then stop it */
const serving = async <T>(
  app: Listenable,
  run: (base: string) => Promise<T>,
): Promise<T> => {
  const listening = app.listen({ port: 0, hostname: "127.0.0.1" });
  try {
    return await run(`http://127.0.0.1:${listening.server?.port}`);
  } finally {
    await listening.stop();
  }
};

const mintRequest = (base: string, path = "publisher/site-demo.git") =>
  fetch(`${base}/internal/repositories/${path}/read-tokens`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer arbor_pat_service",
    },
    body: JSON.stringify({ organizationId: "idp-ws-1", ttlSeconds: 3600 }),
  });

describe("listeners", () => {
  test("the internal listener serves the mint route, and nothing else", async () => {
    const app = createInternalApp({
      authenticate: async () => caller,
      mint: async () => minted,
    });

    await serving(app, async (base) => {
      const response = await mintRequest(base);
      expect(response.status).toBe(200);
      expect((await response.json()).token).toBe("arbor_pat_minted");

      // health and every other path stay on the public listener
      expect((await fetch(`${base}/health`)).status).toBe(404);
      expect((await fetch(`${base}/graphql`, { method: "POST" })).status).toBe(
        404,
      );
    });
  });

  test("the internal listener still demands the minter's credential", async () => {
    const app = createInternalApp({
      authenticate: async () => null,
      mint: async () => minted,
    });

    await serving(app, async (base) => {
      const response = await mintRequest(base);
      expect(response.status).toBe(401);
    });
  });

  test("the public listener refuses every /internal path, whatever it mounts", async () => {
    let mintCalls = 0;
    // even with the internal routes mounted by mistake, and a catch-all
    // behind them, the refusal answers first
    const app = new Elysia()
      .use(refuseInternalRoutes)
      .get("/health", () => ({ status: "ok" }))
      .use(
        createInternalRoutes({
          authenticate: async () => caller,
          mint: async () => {
            mintCalls++;
            return minted;
          },
        }),
      )
      .all("*", () => "public");

    await serving(app, async (base) => {
      const refused = await mintRequest(base);
      expect(refused.status).toBe(404);
      expect(await refused.json()).toEqual({
        error: "Not found",
        code: "NOT_FOUND",
      });
      for (const [method, path] of [
        ["GET", "/internal"],
        ["GET", "/internal/"],
        ["POST", "/internal/anything"],
        ["DELETE", "/internal/repositories/a/b/read-tokens"],
      ] as const) {
        expect((await fetch(`${base}${path}`, { method })).status).toBe(404);
      }
      expect(mintCalls).toBe(0);

      // only that prefix: health and look-alike paths are untouched
      expect((await fetch(`${base}/health`)).status).toBe(200);
      expect(await (await fetch(`${base}/internals`)).text()).toBe("public");
    });
  });
});
