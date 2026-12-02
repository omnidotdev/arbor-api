import { describe, expect, it } from "bun:test";

import { createSchema, createYoga } from "graphql-yoga";

import armorPlugin from "./armor.plugin";

const yoga = createYoga({
  schema: createSchema({
    typeDefs: /* GraphQL */ `
      type Node {
        a: String
        b: String
        c: String
        child: Node
        children(first: Int): [Node]
      }

      type Query {
        node: Node
      }
    `,
    resolvers: { Query: { node: () => null } },
  }),
  plugins: armorPlugin,
  maskedErrors: false,
});

/** Run a query and return its error messages (empty when it was accepted) */
const errorsFor = async (query: string) => {
  const response = await yoga.fetch("http://localhost/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const body = (await response.json()) as {
    errors?: { message: string }[];
  };
  return (body.errors ?? []).map((e) => e.message);
};

/**
 * A query whose root selection runs through a chain of `length` fragment
 * spreads before reaching `selection`
 */
const fragmentChain = (length: number, selection: string) =>
  [
    "query Fragments { ...F0 }",
    ...Array.from(
      { length },
      (_, i) =>
        `fragment F${i} on Query { ${i < length - 1 ? `...F${i + 1}` : selection} }`,
    ),
  ].join("\n");

describe("armor cost limit", () => {
  it("prices a selection written with fragments like the same selection inlined", async () => {
    // scores ~10300 when each spread counts as an extra nesting level (over
    // the 8000 limit), and ~610 flattened
    const query = fragmentChain(4, "__typename ".repeat(400));

    expect(await errorsFor(query)).toEqual([]);
  });

  it("still rejects a query whose real cost is over the limit", async () => {
    // three nested lists of 100 rows, ~22M, inlined
    const errors = await errorsFor(
      "{ node { children(first: 100) { a b c children(first: 100) { a b c children(first: 100) { a b c } } } } }",
    );

    expect(errors.some((m) => /cost limit/i.test(m))).toBe(true);
  });
});

describe("armor depth limit", () => {
  it("measures a selection written with fragments by its fields, not its spreads", async () => {
    // two fields deep, but reads as 22 when each spread counts as extra
    // nesting levels (over the limit of 10)
    const query = fragmentChain(10, "node { a }");

    expect(await errorsFor(query)).toEqual([]);
  });

  it("still rejects a query whose real field depth is over the limit", async () => {
    const query = `{ node { ${"child { ".repeat(12)}a${" }".repeat(12)} } }`;
    const errors = await errorsFor(query);

    expect(errors.some((m) => m.includes("depth limit"))).toBe(true);
  });
});
