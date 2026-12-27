/**
 * Preloaded into a server under test (`bun --preload`): lets the server start
 * without a database, by answering every query with no rows and serving a
 * schema of one field, since the real one is read from the database
 */

import { plugin } from "bun";

import { buildSchema } from "graphql";
import pg from "pg";
import * as postgraphile from "postgraphile";

pg.Pool.prototype.connect = (async () => ({
  query: async () => ({ rows: [], rowCount: 0 }),
  release: () => {},
})) as never;
pg.Pool.prototype.query = (async () => ({ rows: [], rowCount: 0 })) as never;

const exports = {
  ...postgraphile,
  makeSchema: async () => ({
    schema: buildSchema("type Query { ok: String }"),
  }),
};

plugin({
  name: "without-database",
  setup: (build) => {
    build.module("postgraphile", () => ({ exports, loader: "object" }));
  },
});
