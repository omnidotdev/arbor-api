import { describe, expect, test } from "bun:test";

import { getOperationAST, parse } from "graphql";

import {
  OBSERVER_SETTING,
  buildPgSettings,
  isProductControlOperation,
  operationExceedsScope,
} from "./authentication.plugin";

import type { TokenScope } from "lib/auth/tokenScope";

const readScope: TokenScope = { permission: "read", repositories: null };
const writeScope: TokenScope = { permission: "write", repositories: null };

describe("buildPgSettings", () => {
  test("carries the observer id into the Postgres session", () => {
    const settings = buildPgSettings("8e7ffe48-fe56-48e6-b54e-4bb0aac1d2ea");

    expect(settings).toEqual({
      [OBSERVER_SETTING]: "8e7ffe48-fe56-48e6-b54e-4bb0aac1d2ea",
    });
  });

  test("sets the key explicitly for an anonymous caller", () => {
    // an omitted key reads back as null rather than empty, and a policy written
    // against the empty string would then not match. Always setting it keeps the
    // anonymous case explicit
    expect(buildPgSettings(undefined)).toEqual({ [OBSERVER_SETTING]: "" });
  });

  test("never omits the key, so a stale session value cannot be inherited", () => {
    for (const observerId of [undefined, "", "user-1"]) {
      expect(Object.keys(buildPgSettings(observerId))).toEqual([
        OBSERVER_SETTING,
      ]);
    }
  });

  test("produces a value a policy can cast without raising", () => {
    // policies must read this as nullif(current_setting(...), '')::uuid. The
    // empty string is what makes that null rather than a cast error
    expect(buildPgSettings(undefined)[OBSERVER_SETTING]).toBe("");
  });
});

describe("operationExceedsScope", () => {
  test("blocks a mutation from a read-only token", () => {
    expect(operationExceedsScope(readScope, "mutation")).toBe(true);
  });

  test("permits reads from a read-only token", () => {
    expect(operationExceedsScope(readScope, "query")).toBe(false);
    expect(operationExceedsScope(readScope, "subscription")).toBe(false);
  });

  test("permits every operation for a write token", () => {
    for (const op of ["query", "mutation", "subscription"])
      expect(operationExceedsScope(writeScope, op)).toBe(false);
  });

  test("defers to other layers when no scope was resolved", () => {
    // an absent scope means no credential was resolved on the request; the
    // guard must not block, leaving anonymous handling to authz/RLS
    expect(operationExceedsScope(undefined, "mutation")).toBe(false);
  });

  test("does not block when the operation type is unknown", () => {
    // a document the executor could not resolve to an operation is left to it,
    // not denied here
    expect(operationExceedsScope(readScope, undefined)).toBe(false);
  });
});

describe("isProductControlOperation", () => {
  const halcyon = {
    identityProviderId: "02ee38fc-a0c9-4804-b931-535e72bee6fb",
  };
  const keystone = {
    identityProviderId: "17362f35-7ff9-44e3-9fd3-99ed4adf36d9",
  };
  const op = (source: string) => getOperationAST(parse(source));

  test("lets a product's own read-only token manage its grants", () => {
    expect(
      isProductControlOperation(
        op(
          'mutation { grantRepositoryToProduct(input: { repositoryId: "r" }) { error } }',
        ),
        halcyon,
        readScope,
      ),
    ).toBe(true);
    expect(
      isProductControlOperation(
        op(
          'mutation { a: grantRepositoryToProduct(input: { repositoryId: "r" }) { error } b: revokeProductRepositoryGrant(input: { repositoryId: "r" }) { error } }',
        ),
        halcyon,
        readScope,
      ),
    ).toBe(true);
  });

  test("never lets a product turn its own landing on", () => {
    expect(
      isProductControlOperation(
        op(
          'mutation { setProductGrantLanding(input: { repositoryId: "r", grantId: "g", enabled: true }) { error } }',
        ),
        halcyon,
        readScope,
      ),
    ).toBe(false);
  });

  test("refuses any other mutation, even alongside a grant mutation", () => {
    expect(
      isProductControlOperation(
        op(
          'mutation { grantRepositoryToProduct(input: { repositoryId: "r" }) { error } deleteRepository(input: { rowId: "r" }) { clientMutationId } }',
        ),
        halcyon,
        readScope,
      ),
    ).toBe(false);
    expect(
      isProductControlOperation(
        op("mutation { ...F } fragment F on Mutation { __typename }"),
        halcyon,
        readScope,
      ),
    ).toBe(false);
  });

  test("refuses a caller that is not a grantable product, or a confined token", () => {
    const grant = op(
      'mutation { grantRepositoryToProduct(input: { repositoryId: "r" }) { error } }',
    );
    expect(isProductControlOperation(grant, keystone, readScope)).toBe(false);
    expect(isProductControlOperation(grant, null, readScope)).toBe(false);
    expect(
      isProductControlOperation(grant, halcyon, {
        permission: "read",
        repositories: [
          { repositoryId: "r", refPatterns: null, pathPatterns: null },
        ],
      }),
    ).toBe(false);
    expect(
      isProductControlOperation(grant, halcyon, {
        ...readScope,
        boundOrganizationId: "o",
      }),
    ).toBe(false);
    expect(isProductControlOperation(grant, halcyon, undefined)).toBe(false);
  });

  test("never applies to a query", () => {
    expect(
      isProductControlOperation(
        op('{ productEligibleRepositories(idpOrganizationId: "o") { error } }'),
        halcyon,
        readScope,
      ),
    ).toBe(false);
  });
});
