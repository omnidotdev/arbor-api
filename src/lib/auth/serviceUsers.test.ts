import { describe, expect, test } from "bun:test";

import {
  FIRST_PARTY_SERVICE_USERS,
  isServiceUser,
  isServiceUserWith,
} from "lib/auth/serviceUsers";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Arbor service-user registry guards.
 *
 * For a principal with a Gatekeeper account, the identityProviderId is the
 * Gatekeeper `sub` and MUST equal the id the gatekeeper-app service-user seed
 * pins for the same principal, or the two services would resolve different
 * users for one token. The value is asserted literally here so a drift on
 * either side fails a test.
 */
describe("FIRST_PARTY_SERVICE_USERS", () => {
  test("every identityProviderId is a valid UUID", () => {
    for (const def of FIRST_PARTY_SERVICE_USERS) {
      expect(def.identityProviderId).toMatch(UUID_RE);
    }
  });

  test("identityProviderIds, usernames, and emails are unique", () => {
    const subs = FIRST_PARTY_SERVICE_USERS.map((d) => d.identityProviderId);
    const usernames = FIRST_PARTY_SERVICE_USERS.map((d) => d.username);
    const emails = FIRST_PARTY_SERVICE_USERS.map((d) => d.email);
    expect(new Set(subs).size).toBe(subs.length);
    expect(new Set(usernames).size).toBe(usernames.length);
    expect(new Set(emails).size).toBe(emails.length);
  });

  test("pins the Keystone publisher to the shared Gatekeeper sub", () => {
    const keystone = FIRST_PARTY_SERVICE_USERS.find(
      (d) => d.username === "keystone",
    );
    // Must match gatekeeper-app FIRST_PARTY_SERVICE_USERS keystone-publisher.id
    expect(keystone?.identityProviderId).toBe(
      "17362f35-7ff9-44e3-9fd3-99ed4adf36d9",
    );
    expect(keystone?.email).toBe("keystone-publisher@omni.dev");
    expect(keystone?.patName).toBe("keystone-publisher");
  });

  test("no longer seeds Fractal's retired shared build reader", () => {
    // Its PAT was copied into every project namespace; builds now clone with
    // read tokens minted per repository and workspace, and the PAT is revoked
    expect(
      FIRST_PARTY_SERVICE_USERS.some(
        (d) =>
          d.username === "fractal-builds" ||
          d.identityProviderId === "a62c31cb-2e76-4c3e-b1de-3766669398fd",
      ),
    ).toBe(false);
  });

  test("the token minter is its own read-only principal with no Gatekeeper account", () => {
    const minter = FIRST_PARTY_SERVICE_USERS.find(
      (d) => d.username === "fractal-token-minter",
    );
    expect(minter?.identityProviderId).toBe(
      "5284986e-0655-4897-b2a3-20795589ed93",
    );
    expect(minter?.patPermission).toBe("read");
    expect(minter?.actsForMembers).toBe(false);
  });

  test("only the Keystone publisher acts for members", () => {
    expect(
      FIRST_PARTY_SERVICE_USERS.filter((d) => d.actsForMembers).map(
        (d) => d.username,
      ),
    ).toEqual(["keystone"]);
  });

  test("only the dedicated token minter mints repository read tokens", () => {
    expect(
      FIRST_PARTY_SERVICE_USERS.filter((d) => d.mintsRepositoryReadTokens).map(
        (d) => d.username,
      ),
    ).toEqual(["fractal-token-minter"]);
  });
});

describe("isServiceUserWith", () => {
  const builds = {
    identityProviderId: "a62c31cb-2e76-4c3e-b1de-3766669398fd",
  };
  const minter = {
    identityProviderId: "5284986e-0655-4897-b2a3-20795589ed93",
  };
  const keystone = {
    identityProviderId: "17362f35-7ff9-44e3-9fd3-99ed4adf36d9",
  };

  test("matches a service user on the flag its definition sets", () => {
    expect(isServiceUserWith(minter, "mintsRepositoryReadTokens")).toBe(true);
    expect(isServiceUserWith(keystone, "actsForMembers")).toBe(true);
  });

  test("refuses a service user without the flag, anyone else, and no one", () => {
    expect(isServiceUserWith(keystone, "mintsRepositoryReadTokens")).toBe(
      false,
    );
    // the retired shared build reader is no service user at all
    expect(isServiceUserWith(builds, "mintsRepositoryReadTokens")).toBe(false);
    expect(isServiceUserWith(builds, "actsForMembers")).toBe(false);
    expect(isServiceUser(builds)).toBe(false);
    expect(isServiceUserWith(minter, "actsForMembers")).toBe(false);
    expect(
      isServiceUserWith({ identityProviderId: "someone" }, "actsForMembers"),
    ).toBe(false);
    expect(isServiceUserWith(null, "mintsRepositoryReadTokens")).toBe(false);
  });
});

describe("isServiceUser", () => {
  test("matches every first-party service user and no one else", () => {
    for (const def of FIRST_PARTY_SERVICE_USERS) {
      expect(isServiceUser(def)).toBe(true);
    }
    expect(isServiceUser({ identityProviderId: "someone" })).toBe(false);
  });
});
