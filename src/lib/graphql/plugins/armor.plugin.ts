import { EnvelopArmor } from "@escape.tech/graphql-armor";
import { createQueryLimitsPlugin } from "@omnidotdev/providers/graphql";

import { GRAPHQL_MAX_COMPLEXITY_COST, isProdEnv } from "lib/config/env.config";

/**
 * Floor for the query-cost ceiling. Lists are priced at the rows they read
 * (`first`/`last`, or the default page size of 100 when left out), so this
 * sits 25% over the costliest operation arbor-app sends at full pages
 * (ProjectBySlug, a project's repositories with their relationships, ~10.6M).
 * The ceiling must never drop below what those legitimate pages need, so this
 * guards against a stale or misconfigured per-deployment value (production
 * shipped 400); a higher env value is still honored. Three nested lists of 100
 * are refused
 */
const MIN_COMPLEXITY_COST = 14_000_000;

const maxCost = Math.max(
  Number(GRAPHQL_MAX_COMPLEXITY_COST) || MIN_COMPLEXITY_COST,
  MIN_COMPLEXITY_COST,
);

/**
 * GraphQL Armor security plugin.
 * @see https://github.com/escape-technologies/graphql-armor
 */
const armor = new EnvelopArmor({
  // https://escape.tech/graphql-armor/docs/plugins/block-field-suggestions
  blockFieldSuggestion: {
    enabled: isProdEnv,
  },
  // https://escape.tech/graphql-armor/docs/plugins/max-depth
  maxDepth: {
    enabled: true,
    n: 10,
    // Measure depth by fields, not fragment spreads. Unflattened, every spread
    // counts as one extra nesting level, so a shallow selection written with
    // fragments (the codegen norm) can read as deeper than the limit while the
    // same fields inlined pass. Inlining sidesteps that, so it protects nothing
    flattenFragments: true,
  },
  // priced by the query limits plugin below instead, which reads `first`
  // from the variables; armor's own cost limit counts a variable or omitted
  // `first` as one row
  costLimit: {
    enabled: false,
  },
});

/**
 * Armor plus the query limits: `first`/`last` over 100 is refused, a list
 * queried with neither gets 100 rows, and an operation costing more than the
 * cost limit (lists priced at the rows they read) is refused
 */
const armorPlugin = [
  ...armor.protect().plugins,
  createQueryLimitsPlugin({
    maxCost: maxCost,
    objectCost: 2,
    scalarCost: 1,
    depthCostFactor: 1.5,
  }),
];

export default armorPlugin;
