import { describe, expect, test } from "bun:test";

import {
  administersRepository,
  administersRepositoryWorkspace,
  holdsOwnerPowers,
  loadRepositoryStanding,
  standingAdministers,
  standingWrites,
  toRepositoryOwnership,
} from "./repositoryAuthority";

import type { RepositoryStanding } from "./repositoryAuthority";

/**
 * Workspace `idp-ws` holds a repository created by alice. Bob owns the
 * workspace, erin administers it, and dave is a plain member
 */
const workspaceRepository = { ownerId: "alice", organizationIdpId: "idp-ws" };
const personalRepository = { ownerId: "alice", organizationIdpId: null };

const member = [{ id: "idp-ws", roles: ["member"] }];
const owner = [{ id: "idp-ws", roles: ["owner"] }];
const admin = [{ id: "idp-ws", roles: ["admin"] }];
const elsewhere = [{ id: "idp-other", roles: ["owner"] }];

describe("toRepositoryOwnership", () => {
  test("a personal repository has no workspace", () => {
    expect(
      toRepositoryOwnership({ ownerId: "alice", organizationId: null }),
    ).toEqual({ ownerId: "alice", organizationIdpId: null });
  });

  test("a workspace repository carries its workspace's identity-provider id", () => {
    expect(
      toRepositoryOwnership({
        ownerId: "alice",
        organizationId: "org-row",
        organization: { idpOrganizationId: "idp-ws" },
      }),
    ).toEqual(workspaceRepository);
  });

  test("a workspace repository whose workspace did not load is never personal", () => {
    const ownership = toRepositoryOwnership({
      ownerId: "alice",
      organizationId: "org-row",
      organization: null,
    });
    expect(ownership.organizationIdpId).not.toBeNull();
    expect(holdsOwnerPowers(ownership, "alice", [])).toBe(false);
    expect(holdsOwnerPowers(ownership, "alice", member)).toBe(false);
  });
});

describe("holdsOwnerPowers", () => {
  test("a personal repository is its owner's outright", () => {
    expect(holdsOwnerPowers(personalRepository, "alice", [])).toBe(true);
    expect(holdsOwnerPowers(personalRepository, "bob", owner)).toBe(false);
  });

  test("a workspace repository's owner holds them only while a member", () => {
    expect(holdsOwnerPowers(workspaceRepository, "alice", member)).toBe(true);
    expect(holdsOwnerPowers(workspaceRepository, "alice", [])).toBe(false);
    expect(holdsOwnerPowers(workspaceRepository, "alice", elsewhere)).toBe(
      false,
    );
  });

  test("never for anyone but the recorded owner", () => {
    expect(holdsOwnerPowers(workspaceRepository, "bob", owner)).toBe(false);
  });
});

describe("administersRepositoryWorkspace", () => {
  test("the workspace's owners and admins, not its members", () => {
    expect(administersRepositoryWorkspace(workspaceRepository, owner)).toBe(
      true,
    );
    expect(administersRepositoryWorkspace(workspaceRepository, admin)).toBe(
      true,
    );
    expect(administersRepositoryWorkspace(workspaceRepository, member)).toBe(
      false,
    );
    expect(administersRepositoryWorkspace(workspaceRepository, elsewhere)).toBe(
      false,
    );
  });

  test("never for a personal repository", () => {
    expect(administersRepositoryWorkspace(personalRepository, owner)).toBe(
      false,
    );
  });
});

describe("administersRepository", () => {
  test("the owner while a member, or a workspace owner or admin", () => {
    expect(administersRepository(workspaceRepository, "alice", member)).toBe(
      true,
    );
    expect(administersRepository(workspaceRepository, "bob", owner)).toBe(true);
    expect(administersRepository(workspaceRepository, "erin", admin)).toBe(
      true,
    );
  });

  test("not a plain member, a departed owner, or another workspace", () => {
    expect(administersRepository(workspaceRepository, "dave", member)).toBe(
      false,
    );
    expect(administersRepository(workspaceRepository, "alice", [])).toBe(false);
    expect(
      administersRepository(workspaceRepository, "mallory", elsewhere),
    ).toBe(false);
  });
});

describe("loadRepositoryStanding", () => {
  const row = {
    ownerId: "alice",
    organizationId: "org-row",
    visibility: "private",
    organization: { idpOrganizationId: "idp-ws" },
    collaborators: [] as Array<{ permission: string }>,
  };

  const dbReturning = (value: unknown) =>
    ({
      query: { repositoryTable: { findFirst: async () => value } },
    }) as unknown as Parameters<typeof loadRepositoryStanding>[0];

  test("null when the repository does not exist", async () => {
    expect(
      await loadRepositoryStanding(dbReturning(undefined), "r", "alice", []),
    ).toBeNull();
  });

  test("reads administration from the ownership rules", async () => {
    expect(
      await loadRepositoryStanding(dbReturning(row), "r", "alice", member),
    ).toEqual({
      visibility: "private",
      administers: true,
      collaboratorPermission: null,
    });
    expect(
      (await loadRepositoryStanding(dbReturning(row), "r", "alice", null))
        ?.administers,
    ).toBe(false);
  });

  test("carries the caller's collaborator permission", async () => {
    const standing = await loadRepositoryStanding(
      dbReturning({ ...row, collaborators: [{ permission: "write" }] }),
      "r",
      "carol",
      [],
    );
    expect(standing?.collaboratorPermission).toBe("write");
    expect(standing?.administers).toBe(false);
  });
});

describe("standingWrites and standingAdministers", () => {
  const standing = (
    administers: boolean,
    collaboratorPermission: string | null,
  ): RepositoryStanding => ({
    visibility: "private",
    administers,
    collaboratorPermission,
  });

  test("an administrator writes and administers", () => {
    expect(standingWrites(standing(true, null))).toBe(true);
    expect(standingAdministers(standing(true, null))).toBe(true);
  });

  test("collaborators at their permission", () => {
    expect(standingWrites(standing(false, "write"))).toBe(true);
    expect(standingAdministers(standing(false, "write"))).toBe(false);
    expect(standingAdministers(standing(false, "admin"))).toBe(true);
    expect(standingWrites(standing(false, "read"))).toBe(false);
  });

  test("nothing for a missing repository or a stranger", () => {
    expect(standingWrites(null)).toBe(false);
    expect(standingAdministers(null)).toBe(false);
    expect(standingWrites(standing(false, null))).toBe(false);
  });
});
