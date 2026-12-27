import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { repositoryPatchChangesSlug } from "./Repository.plugin";
import { repositoryPatchChangesOwnership } from "./repositoryOwnership";
import { userPatchChangesServerColumn } from "./User.plugin";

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

  /** The fields an input type takes */
  const fieldsOf = (input: string) => {
    const body = schema.match(
      new RegExp(`^input ${input} \\{([^}]*)\\}`, "m"),
    )?.[1];
    return [...(body ?? "").matchAll(/^ {2}(\w+):/gm)].map(([, name]) => name);
  };

  test("a person may change only their profile", () => {
    expect(fieldsOf("UserPatch").sort()).toEqual(["avatarUrl", "bio", "name"]);
  });

  test("a workspace's timestamps are the server's", () => {
    for (const input of ["OrganizationInput", "OrganizationPatch"]) {
      const fields = fieldsOf(input);
      expect(fields).toContain("slug");
      expect(fields).not.toContain("createdAt");
      expect(fields).not.toContain("updatedAt");
    }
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

describe("userPatchChangesServerColumn", () => {
  test("flags a patch naming a server-owned column, whatever its value", () => {
    for (const column of [
      "rowId",
      "identityProviderId",
      "username",
      "email",
      "createdAt",
      "updatedAt",
    ])
      for (const value of ["someone", "", null])
        expect(userPatchChangesServerColumn({ [column]: value })).toBe(true);
  });

  test("leaves other patches alone", () => {
    expect(
      userPatchChangesServerColumn({ name: "n", bio: "x", avatarUrl: null }),
    ).toBe(false);
    expect(userPatchChangesServerColumn(undefined)).toBe(false);
  });
});
