import { describe, expect, test } from "bun:test";

import { UNRESTRICTED_SCOPE } from "lib/auth/tokenScope";
import {
  __setOrganizationsForUser,
  __setResolveUserFromPatForTests,
  __setResolveUserFromTokenForTests,
  authenticateGitRequest,
  canReadRepository,
  canWriteRepository,
} from "./gitAccess";

import type { OrganizationClaim } from "@omnidotdev/providers";
import type { SelectUser } from "lib/db/schema";

/** Build a minimal user row for tests */
const makeUser = (overrides: Partial<SelectUser> = {}): SelectUser =>
  ({
    id: "user-1",
    identityProviderId: "idp-1",
    name: "Test User",
    username: "test",
    avatarUrl: null,
    email: "test@example.com",
    bio: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  }) as SelectUser;

/** Build a minimal repo summary for tests */
const makeRepo = (
  overrides: Partial<{
    id: string;
    visibility: "public" | "private";
    ownerId: string;
    organizationId: string | null;
  }> = {},
) => ({
  id: "repo-1",
  visibility: "private" as "public" | "private",
  ownerId: "owner-1",
  organizationId: null as string | null,
  ...overrides,
});

/**
 * Build a stub db whose repositoryTable.findFirst returns the given
 * collaborators, and organizationTable.findFirst returns the given org.
 */
const makeDb = (opts: {
  collaborators?: Array<{ userId: string; permission: string }>;
  organization?: { id: string; idpOrganizationId: string } | null;
  /** An active product grant the caller holds on the repository */
  grant?: { id: string; refPatterns: string[]; landWhenChecksPass: boolean };
}) =>
  ({
    query: {
      productRepositoryGrantTable: {
        findFirst: async (_args: unknown) => opts.grant ?? null,
      },
      repositoryTable: {
        findFirst: async (_args: unknown) => ({
          collaborators: opts.collaborators ?? [],
        }),
      },
      organizationTable: {
        findFirst: async (_args: unknown) => opts.organization ?? null,
      },
    },
  }) as unknown as Parameters<typeof canReadRepository>[2];

const orgClaim = (
  id: string,
  roles: string[] = ["member"],
): OrganizationClaim => ({
  id,
  name: "Org",
  slug: "org",
  type: "team",
  roles,
  teams: [],
});

describe("authenticateGitRequest scope", () => {
  test("surfaces the resolved credential's scope alongside the user", async () => {
    const user = makeUser();
    __setResolveUserFromPatForTests(async () => ({
      user,
      organizations: [],
      scope: {
        permission: "read",
        repositories: [
          { repositoryId: "repo-1", refPatterns: null, pathPatterns: null },
        ],
      },
      claimsSource: "mirror",
    }));

    const req = new Request("http://localhost/git/foo/bar/info/refs", {
      headers: { authorization: "Bearer arbor_pat_scoped" },
    });
    const result = await authenticateGitRequest(req);

    expect(result?.user.id).toBe(user.id);
    expect(result?.scope.permission).toBe("read");
    expect(result?.scope.repositories).toEqual([
      { repositoryId: "repo-1", refPatterns: null, pathPatterns: null },
    ]);

    __setResolveUserFromPatForTests(null);
  });

  test("surfaces the caller's organization claims", async () => {
    const user = makeUser();
    __setResolveUserFromPatForTests(async () => ({
      user,
      organizations: [orgClaim("idp-org-1", ["admin"])],
      scope: UNRESTRICTED_SCOPE,
      claimsSource: "mirror",
    }));

    const req = new Request("http://localhost/git/foo/bar/info/refs", {
      headers: { authorization: "Bearer arbor_pat_org" },
    });
    const result = await authenticateGitRequest(req);

    // needed by callers that make membership decisions, e.g. creating a
    // repository inside an organization over MCP
    expect(result?.organizations.map((org) => org.id)).toEqual(["idp-org-1"]);
    // and where they came from, so such a caller never writes a token's
    // mirror-served claims back into the mirror
    expect(result?.claimsSource).toBe("mirror");

    __setResolveUserFromPatForTests(null);
  });

  test("an IDP session token carries unrestricted scope", async () => {
    const user = makeUser();
    __setResolveUserFromTokenForTests(async () => ({
      user,
      organizations: [],
      scope: { permission: "write", repositories: null },
      claimsSource: "identity",
    }));

    const req = new Request("http://localhost/git/foo/bar/info/refs", {
      headers: { authorization: "Bearer session-token" },
    });
    const result = await authenticateGitRequest(req);

    expect(result?.scope.permission).toBe("write");
    expect(result?.scope.repositories).toBeNull();
    expect(result?.claimsSource).toBe("identity");

    __setResolveUserFromTokenForTests(null);
  });
});

describe("authenticateGitRequest", () => {
  test("returns null when no Authorization header is present", async () => {
    const req = new Request("http://localhost/git/foo/bar/info/refs");
    const user = await authenticateGitRequest(req);
    expect(user).toBeNull();
  });

  test("parses a Bearer token and resolves the user", async () => {
    const user = makeUser();
    let seenToken: string | null = null;
    __setResolveUserFromTokenForTests(async (token) => {
      seenToken = token;
      return {
        user,
        organizations: [],
        scope: UNRESTRICTED_SCOPE,
        claimsSource: "identity",
      };
    });

    const req = new Request("http://localhost/git/foo/bar/info/refs", {
      headers: { authorization: "Bearer my-access-token" },
    });
    const result = await authenticateGitRequest(req);

    expect(seenToken as string | null).toBe("my-access-token");
    expect(result?.user.id).toBe(user.id);

    __setResolveUserFromTokenForTests(null);
  });

  test("parses a Basic auth password as the token (git CLI style)", async () => {
    const user = makeUser();
    let seenToken: string | null = null;
    __setResolveUserFromTokenForTests(async (token) => {
      seenToken = token;
      return {
        user,
        organizations: [],
        scope: UNRESTRICTED_SCOPE,
        claimsSource: "identity",
      };
    });

    // git sends base64(username:password); password is the access token
    const basic = Buffer.from("git:my-access-token").toString("base64");
    const req = new Request("http://localhost/git/foo/bar/info/refs", {
      headers: { authorization: `Basic ${basic}` },
    });
    const result = await authenticateGitRequest(req);

    expect(seenToken as string | null).toBe("my-access-token");
    expect(result?.user.id).toBe(user.id);

    __setResolveUserFromTokenForTests(null);
  });

  test("returns null when the token is invalid", async () => {
    __setResolveUserFromTokenForTests(async () => null);

    const req = new Request("http://localhost/git/foo/bar/info/refs", {
      headers: { authorization: "Bearer bad-token" },
    });
    const result = await authenticateGitRequest(req);
    expect(result).toBeNull();

    __setResolveUserFromTokenForTests(null);
  });

  test("routes an arbor_pat_ token to the PAT resolver, not the JWT resolver", async () => {
    const patUser = makeUser({ id: "pat-user" });
    let patToken: string | null = null;
    let jwtCalled = false;
    __setResolveUserFromPatForTests(async (token) => {
      patToken = token;
      return {
        user: patUser,
        organizations: [],
        scope: UNRESTRICTED_SCOPE,
        claimsSource: "mirror",
      };
    });
    __setResolveUserFromTokenForTests(async () => {
      jwtCalled = true;
      return null;
    });

    // git sends the PAT as the Basic-auth password
    const basic = Buffer.from("test:arbor_pat_secret").toString("base64");
    const req = new Request("http://localhost/git/foo/bar/info/refs", {
      headers: { authorization: `Basic ${basic}` },
    });
    const result = await authenticateGitRequest(req);

    expect(patToken as string | null).toBe("arbor_pat_secret");
    expect(jwtCalled).toBe(false);
    expect(result?.user.id).toBe(patUser.id);

    __setResolveUserFromPatForTests(null);
    __setResolveUserFromTokenForTests(null);
  });

  test("routes a non-PAT token to the JWT resolver, not the PAT resolver", async () => {
    let patCalled = false;
    let jwtToken: string | null = null;
    const jwtUser = makeUser({ id: "jwt-user" });
    __setResolveUserFromPatForTests(async () => {
      patCalled = true;
      return null;
    });
    __setResolveUserFromTokenForTests(async (token) => {
      jwtToken = token;
      return {
        user: jwtUser,
        organizations: [],
        scope: UNRESTRICTED_SCOPE,
        claimsSource: "identity",
      };
    });

    const req = new Request("http://localhost/git/foo/bar/info/refs", {
      headers: { authorization: "Bearer session-jwt" },
    });
    const result = await authenticateGitRequest(req);

    expect(jwtToken as string | null).toBe("session-jwt");
    expect(patCalled).toBe(false);
    expect(result?.user.id).toBe(jwtUser.id);

    __setResolveUserFromPatForTests(null);
    __setResolveUserFromTokenForTests(null);
  });

  test("returns null when a PAT does not resolve", async () => {
    __setResolveUserFromPatForTests(async () => null);

    const basic = Buffer.from("test:arbor_pat_bad").toString("base64");
    const req = new Request("http://localhost/git/foo/bar/info/refs", {
      headers: { authorization: `Basic ${basic}` },
    });
    const result = await authenticateGitRequest(req);
    expect(result).toBeNull();

    __setResolveUserFromPatForTests(null);
  });
});

describe("canReadRepository with a workspace-bound read token", () => {
  const minted = {
    permission: "read" as const,
    repositories: [
      { repositoryId: "repo-1", refPatterns: null, pathPatterns: null },
    ],
    boundOrganizationId: "org-row-1",
  };
  // the build reader: no owner, collaborator, or membership rights anywhere
  const builds = makeUser({ id: "fractal-builds" });

  test("reads the private repository it was minted for", async () => {
    const repo = makeRepo({ id: "repo-1", organizationId: "org-row-1" });
    expect(await canReadRepository(builds, repo, makeDb({}), minted)).toBe(
      true,
    );
  });

  test("reads nothing once the repository is in another workspace", async () => {
    const repo = makeRepo({ id: "repo-1", organizationId: "org-row-2" });
    expect(await canReadRepository(builds, repo, makeDb({}), minted)).toBe(
      false,
    );
  });

  test("never reads another private repository of the workspace", async () => {
    const repo = makeRepo({ id: "repo-2", organizationId: "org-row-1" });
    expect(await canReadRepository(builds, repo, makeDb({}), minted)).toBe(
      false,
    );
  });

  test("never stands in for write access", async () => {
    const repo = makeRepo({ id: "repo-1", organizationId: "org-row-1" });
    expect(await canWriteRepository(builds, repo, makeDb({}))).toBe(false);
  });
});

describe("canReadRepository", () => {
  test("public repo is readable anonymously", async () => {
    const repo = makeRepo({ visibility: "public" });
    expect(await canReadRepository(null, repo, makeDb({}))).toBe(true);
  });

  test("private repo is NOT readable anonymously (fail closed)", async () => {
    const repo = makeRepo({ visibility: "private" });
    expect(await canReadRepository(null, repo, makeDb({}))).toBe(false);
  });

  test("private repo is readable by its owner", async () => {
    const user = makeUser({ id: "owner-1" });
    const repo = makeRepo({ visibility: "private", ownerId: "owner-1" });
    expect(await canReadRepository(user, repo, makeDb({}))).toBe(true);
  });

  test("private repo is readable by a collaborator (any role)", async () => {
    const user = makeUser({ id: "collab-1" });
    const repo = makeRepo({ visibility: "private", ownerId: "owner-1" });
    const db = makeDb({
      collaborators: [{ userId: "collab-1", permission: "read" }],
    });
    expect(await canReadRepository(user, repo, db)).toBe(true);
  });

  test("private org repo is readable by an org member", async () => {
    const user = makeUser({ id: "member-1" });
    __setOrganizationsForUser(user, [orgClaim("idp-org-1", ["member"])]);
    const repo = makeRepo({
      visibility: "private",
      ownerId: "owner-1",
      organizationId: "org-1",
    });
    const db = makeDb({
      organization: { id: "org-1", idpOrganizationId: "idp-org-1" },
    });
    expect(await canReadRepository(user, repo, db)).toBe(true);
  });

  test("private repo is NOT readable by an authenticated non-member (fail closed)", async () => {
    const user = makeUser({ id: "stranger-1" });
    const repo = makeRepo({ visibility: "private", ownerId: "owner-1" });
    expect(await canReadRepository(user, repo, makeDb({}))).toBe(false);
  });

  test("a workspace repository's owner reads it only while a member", async () => {
    const repo = makeRepo({ ownerId: "owner-1", organizationId: "org-1" });
    const db = makeDb({
      organization: { id: "org-1", idpOrganizationId: "idp-org-1" },
    });

    const member = makeUser({ id: "owner-1" });
    __setOrganizationsForUser(member, [orgClaim("idp-org-1", ["member"])]);
    expect(await canReadRepository(member, repo, db)).toBe(true);

    const departed = makeUser({ id: "owner-1" });
    __setOrganizationsForUser(departed, []);
    expect(await canReadRepository(departed, repo, db)).toBe(false);
  });
});

describe("canWriteRepository", () => {
  test("never writable anonymously", async () => {
    const repo = makeRepo({ visibility: "public" });
    expect(await canWriteRepository(null, repo, makeDb({}))).toBe(false);
  });

  test("writable by the owner", async () => {
    const user = makeUser({ id: "owner-1" });
    const repo = makeRepo({ ownerId: "owner-1" });
    expect(await canWriteRepository(user, repo, makeDb({}))).toBe(true);
  });

  test("writable by a collaborator with write permission", async () => {
    const user = makeUser({ id: "collab-1" });
    const repo = makeRepo({ ownerId: "owner-1" });
    const db = makeDb({
      collaborators: [{ userId: "collab-1", permission: "write" }],
    });
    expect(await canWriteRepository(user, repo, db)).toBe(true);
  });

  test("writable by a collaborator with admin permission", async () => {
    const user = makeUser({ id: "collab-1" });
    const repo = makeRepo({ ownerId: "owner-1" });
    const db = makeDb({
      collaborators: [{ userId: "collab-1", permission: "admin" }],
    });
    expect(await canWriteRepository(user, repo, db)).toBe(true);
  });

  test("NOT writable by a read-only collaborator (fail closed)", async () => {
    const user = makeUser({ id: "collab-1" });
    const repo = makeRepo({ ownerId: "owner-1" });
    const db = makeDb({
      collaborators: [{ userId: "collab-1", permission: "read" }],
    });
    expect(await canWriteRepository(user, repo, db)).toBe(false);
  });

  test("writable by an org member with admin/owner role", async () => {
    const user = makeUser({ id: "member-1" });
    __setOrganizationsForUser(user, [orgClaim("idp-org-1", ["admin"])]);
    const repo = makeRepo({ ownerId: "owner-1", organizationId: "org-1" });
    const db = makeDb({
      organization: { id: "org-1", idpOrganizationId: "idp-org-1" },
    });
    expect(await canWriteRepository(user, repo, db)).toBe(true);
  });

  test("a workspace repository's owner writes only while a member", async () => {
    const repo = makeRepo({ ownerId: "owner-1", organizationId: "org-1" });
    const db = makeDb({
      organization: { id: "org-1", idpOrganizationId: "idp-org-1" },
    });

    const member = makeUser({ id: "owner-1" });
    __setOrganizationsForUser(member, [orgClaim("idp-org-1", ["member"])]);
    expect(await canWriteRepository(member, repo, db)).toBe(true);

    const departed = makeUser({ id: "owner-1" });
    __setOrganizationsForUser(departed, []);
    expect(await canWriteRepository(departed, repo, db)).toBe(false);
  });

  test("a departed owner still writes through a collaborator grant", async () => {
    const repo = makeRepo({ ownerId: "owner-1", organizationId: "org-1" });
    const departed = makeUser({ id: "owner-1" });
    __setOrganizationsForUser(departed, []);
    const db = makeDb({
      organization: { id: "org-1", idpOrganizationId: "idp-org-1" },
      collaborators: [{ userId: "owner-1", permission: "write" }],
    });
    expect(await canWriteRepository(departed, repo, db)).toBe(true);
  });

  test("NOT writable by an org member with only member role (fail closed)", async () => {
    const user = makeUser({ id: "member-1" });
    __setOrganizationsForUser(user, [orgClaim("idp-org-1", ["member"])]);
    const repo = makeRepo({ ownerId: "owner-1", organizationId: "org-1" });
    const db = makeDb({
      organization: { id: "org-1", idpOrganizationId: "idp-org-1" },
    });
    expect(await canWriteRepository(user, repo, db)).toBe(false);
  });
});

describe("product repository grants", () => {
  const grant = {
    id: "grant-1",
    refPatterns: ["refs/heads/halcyon/**"],
    landWhenChecksPass: false,
  };
  const product = makeUser({ id: "halcyon-1" });
  const repo = makeRepo({ ownerId: "owner-1", organizationId: "org-1" });
  const minted = (refPatterns: string[] | null, repositoryId = "repo-1") => ({
    permission: "write" as const,
    repositories: [{ repositoryId, refPatterns, pathPatterns: null }],
  });

  test("an active grant makes a private repository readable to the product", async () => {
    __setOrganizationsForUser(product, []);
    expect(await canReadRepository(product, repo, makeDb({ grant }))).toBe(
      true,
    );
    expect(await canReadRepository(product, repo, makeDb({}))).toBe(false);
  });

  test("writes only with a token confined to the repository within the grant's refs", async () => {
    __setOrganizationsForUser(product, []);
    const db = makeDb({ grant });

    expect(
      await canWriteRepository(
        product,
        repo,
        db,
        minted(["refs/heads/halcyon/**"]),
      ),
    ).toBe(true);
    // the product's own unconfined token never writes through a grant
    expect(
      await canWriteRepository(product, repo, db, {
        permission: "write",
        repositories: null,
      }),
    ).toBe(false);
    expect(await canWriteRepository(product, repo, db)).toBe(false);
    // every ref, or a ref outside the grant, is wider than the grant
    expect(await canWriteRepository(product, repo, db, minted(null))).toBe(
      false,
    );
    expect(
      await canWriteRepository(
        product,
        repo,
        db,
        minted(["refs/heads/halcyon/**", "refs/heads/master"]),
      ),
    ).toBe(false);
    // a token confined to another repository
    expect(
      await canWriteRepository(
        product,
        repo,
        db,
        minted(["refs/heads/halcyon/**"], "repo-2"),
      ),
    ).toBe(false);
    // a read token
    expect(
      await canWriteRepository(product, repo, db, {
        ...minted(["refs/heads/halcyon/**"]),
        permission: "read",
      }),
    ).toBe(false);
  });

  test("a revoked grant (none active) reads and writes nothing", async () => {
    __setOrganizationsForUser(product, []);
    const db = makeDb({});
    expect(await canReadRepository(product, repo, db)).toBe(false);
    expect(
      await canWriteRepository(
        product,
        repo,
        db,
        minted(["refs/heads/halcyon/**"]),
      ),
    ).toBe(false);
  });
});
