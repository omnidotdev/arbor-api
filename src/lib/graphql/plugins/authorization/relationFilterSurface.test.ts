import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  assertNoUnlistedRelationFilters,
  loadSchema,
} from "@omnidotdev/providers/graphql-surface";
import { isEnumType } from "graphql";

import { RELATION_FILTER_WHITELIST } from "./RelationFilters.plugin";

/**
 * Relation filters in the committed schema.
 *
 * A relation filter's subquery skips RepositoryReadPlugin, so a new foreign key
 * must not quietly reopen one. Every relation filter the schema exposes must be
 * on the reviewed whitelist in RelationFilters.plugin.ts, and every whitelisted
 * edge must still exist
 */
const schema = loadSchema(
  join(import.meta.dir, "../../../../generated/graphql/schema.graphql"),
);

describe("relation filter surface", () => {
  test("exposes only whitelisted relation filters", () => {
    expect(() =>
      assertNoUnlistedRelationFilters(schema, RELATION_FILTER_WHITELIST),
    ).not.toThrow();
  });

  test("keeps the reverse of a whitelisted edge off", () => {
    const fields = Object.keys(
      (
        schema.getType("UserFilter") as { getFields(): object } | undefined
      )?.getFields() ?? {},
    );

    expect(fields).not.toContain("repositoriesByOwnerId");
    expect(fields).not.toContain("repositoriesByOwnerIdExist");
    expect(fields).not.toContain("repositoryCollaborators");
  });

  test("offers no ordering by an aggregate over related rows", () => {
    const aggregateValues = Object.values(schema.getTypeMap())
      .filter((type) => isEnumType(type) && type.name.endsWith("OrderBy"))
      .flatMap((type) =>
        (isEnumType(type) ? type.getValues() : [])
          .map((value) => `${type.name}.${value.name}`)
          .filter((name) =>
            /_COUNT_(ASC|DESC)$|_COUNT_[A-Z_]+_(ASC|DESC)$/.test(name),
          ),
      );

    expect(aggregateValues).toEqual([]);
  });
});
