import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { repositoryPatchChangesSlug } from "./Repository.plugin";
import { repositoryPatchChangesOwnership } from "./repositoryOwnership";
import { userPatchChangesUsername } from "./User.plugin";

describe("repositoryPatchChangesOwnership", () => {
  test("an ordinary edit does not change ownership", () => {
    expect(repositoryPatchChangesOwnership({ description: "x" })).toBe(false);
    expect(
      repositoryPatchChangesOwnership({ visibility: "private", name: "n" }),
    ).toBe(false);
    expect(repositoryPatchChangesOwnership(undefined)).toBe(false);
    expect(repositoryPatchChangesOwnership(null)).toBe(false);
  });

  test("moving into an organization, out of one, or to another user is a transfer", () => {
    expect(repositoryPatchChangesOwnership({ organizationId: "org-x" })).toBe(
      true,
    );
    expect(repositoryPatchChangesOwnership({ organizationId: null })).toBe(
      true,
    );
    expect(repositoryPatchChangesOwnership({ ownerId: "user-x" })).toBe(true);
  });
});

/**
 * The generated schema is the API surface, so assert on it directly: these are
 * the paths that let a caller put a repository in an organization they do not
 * hold a role in
 */
describe("generated schema", () => {
  const schema = readFileSync(
    join(import.meta.dir, "../../../../generated/graphql/schema.graphql"),
    "utf8",
  );

  test("exposes no mutation that writes organization membership", () => {
    expect(schema).not.toMatch(
      /^\s+(create|update|delete)OrganizationMember\(/m,
    );
  });

  test("RepositoryPatch cannot carry an owner or organization", () => {
    const patch = schema.match(/^input RepositoryPatch \{([^}]*)\}/m)?.[1];
    expect(patch).toBeDefined();
    expect(patch).not.toMatch(/\bownerId\b/);
    expect(patch).not.toMatch(/\borganizationId\b/);
  });

  test("RepositoryPatch cannot carry a slug, which only a rename changes", () => {
    const patch = schema.match(/^input RepositoryPatch \{([^}]*)\}/m)?.[1];
    expect(patch).toBeDefined();
    expect(patch).not.toMatch(/\bslug\b/);
  });

  test("UserPatch cannot carry a username, which only sign-in sets", () => {
    const patch = schema.match(/^input UserPatch \{([^}]*)\}/m)?.[1];
    expect(patch).toBeDefined();
    expect(patch).not.toMatch(/\busername\b/);
  });

  test("the hidden raw createRepository stays hidden", () => {
    expect(schema).not.toMatch(/^\s+createRepository\(/m);
  });
});

describe("repositoryPatchChangesSlug", () => {
  test("flags a patch naming the slug, whatever its value", () => {
    for (const slug of ["new-name", "", null, undefined])
      expect(repositoryPatchChangesSlug({ slug })).toBe(true);
  });

  test("leaves other patches alone", () => {
    expect(repositoryPatchChangesSlug({ description: "x" })).toBe(false);
    expect(repositoryPatchChangesSlug(null)).toBe(false);
  });
});

describe("userPatchChangesUsername", () => {
  test("flags a patch naming the username, whatever its value", () => {
    for (const username of ["someone", "", null])
      expect(userPatchChangesUsername({ username })).toBe(true);
  });

  test("leaves other patches alone", () => {
    expect(userPatchChangesUsername({ bio: "x" })).toBe(false);
    expect(userPatchChangesUsername(undefined)).toBe(false);
  });
});
