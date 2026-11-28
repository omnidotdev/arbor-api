import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildSchema, parse } from "graphql";

import {
  polyrepoGraphGatePlugin,
  readsPolyrepoGraph,
} from "./polyrepoGraphGate.plugin";

/**
 * Server-side polyrepo graph gate. Regression: the org-wide graph was gated
 * only by the client choosing to request `polyrepoGraphAccess`; the same
 * repositories-with-edges read without it returned the paid graph to anyone.
 * Runs against the committed schema, so the field shapes are the real ones
 */
const schema = buildSchema(
  readFileSync(
    join(import.meta.dir, "../../../generated/graphql/schema.graphql"),
    "utf8",
  ),
);

const reads = (source: string, operationName?: string) =>
  readsPolyrepoGraph(schema, parse(source), operationName);

const EDGES = `
  repositoryRelationshipsBySourceRepositoryId {
    nodes { rowId targetRepository { rowId } }
  }
`;

describe("readsPolyrepoGraph", () => {
  test("the app's polyrepo graph query without the opt-in field", () => {
    expect(reads(`query { repositories { nodes { rowId ${EDGES} } } }`)).toBe(
      true,
    );
  });

  test("an aliased edge field", () => {
    expect(
      reads(`query {
        repositories { nodes { out: repositoryRelationshipsBySourceRepositoryId { nodes { rowId } } } }
      }`),
    ).toBe(true);
  });

  test("edges through connection edges instead of nodes", () => {
    expect(
      reads(`query { repositories { edges { node { ${EDGES} } } } }`),
    ).toBe(true);
  });

  test("edges selected through a fragment", () => {
    expect(
      reads(`
        query { repositories { nodes { ...Graph } } }
        fragment Graph on Repository { ${EDGES} }
      `),
    ).toBe(true);
  });

  test("edges selected through an inline fragment", () => {
    expect(
      reads(
        `query { repositories { nodes { ... on Repository { ${EDGES} } } } }`,
      ),
    ).toBe(true);
  });

  test("a workspace's repositories with their edges", () => {
    expect(
      reads(`query {
        organizations { nodes { repositories { nodes { ${EDGES} } } } }
      }`),
    ).toBe(true);
  });

  test("every edge straight from the root", () => {
    expect(reads("query { repositoryRelationships { nodes { rowId } } }")).toBe(
      true,
    );
  });

  test("a repository list without edges stays free", () => {
    expect(reads("query { repositories { nodes { rowId name slug } } }")).toBe(
      false,
    );
  });

  test("the per-project graph (edges through a single repository) stays free", () => {
    expect(
      reads(`query {
        projects { nodes { projectRepositories { nodes { repository { ${EDGES} } } } } }
      }`),
    ).toBe(false);
  });

  test("relationship types stay free", () => {
    expect(
      reads("query { repositoryRelationshipTypes { nodes { rowId name } } }"),
    ).toBe(false);
  });

  test("a self-referencing fragment terminates", () => {
    expect(
      reads(`
        query { repositories { nodes { ...A } } }
        fragment A on Repository { rowId ...A }
      `),
    ).toBe(false);
  });

  test("only the selected operation counts", () => {
    const document = `
      query Free { repositories { nodes { rowId } } }
      query Paid { repositories { nodes { ${EDGES} } } }
    `;
    expect(reads(document, "Free")).toBe(false);
    expect(reads(document, "Paid")).toBe(true);
  });
});

describe("polyrepoGraphGatePlugin", () => {
  const POLYREPO = parse(`query { repositories { nodes { ${EDGES} } } }`);

  /** A free user: no paid memberships */
  const freeDb = {
    query: { organizationMemberTable: { findMany: async () => [] } },
  };

  const execute = (
    document: ReturnType<typeof parse>,
    observer: { id: string } | null,
  ) =>
    (
      polyrepoGraphGatePlugin.onExecute as unknown as (payload: {
        args: unknown;
      }) => Promise<void>
    )({
      args: {
        schema,
        document,
        operationName: null,
        contextValue: { observer, db: freeDb },
      },
    });

  test("refuses a below-tier viewer reading the polyrepo graph", async () => {
    try {
      await execute(POLYREPO, { id: "user-free" });
      throw new Error("expected the gate to refuse");
    } catch (error: any) {
      expect(error.extensions?.code).toBe("GRAPH_TIER_REQUIRED");
      expect(error.extensions?.requiredLevel).toBe(1);
    }
  });

  test("refuses an anonymous caller", async () => {
    await expect(execute(POLYREPO, null)).rejects.toThrow(
      "This feature is available on the Pro plan",
    );
  });

  test("lets every other read through without a plan lookup", async () => {
    const lookups: unknown[] = [];
    const countingDb = {
      query: {
        organizationMemberTable: {
          findMany: async () => {
            lookups.push(1);
            return [];
          },
        },
      },
    };

    await (
      polyrepoGraphGatePlugin.onExecute as unknown as (payload: {
        args: unknown;
      }) => Promise<void>
    )({
      args: {
        schema,
        document: parse("query { repositories { nodes { rowId } } }"),
        operationName: null,
        contextValue: { observer: { id: "user-free" }, db: countingDb },
      },
    });

    expect(lookups).toEqual([]);
  });
});
