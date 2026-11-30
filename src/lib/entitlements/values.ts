/**
 * Read raw entitlement values. Aether sends values as raw JSON, so a limit or
 * level arrives as a number and only the `tier` key as a string; read each by
 * its type rather than assuming a string
 */

import type { EntitlementValue } from "@omnidotdev/providers/billing";

/** Known plan tiers (anything else resolves to `free`) */
const TIERS = ["free", "pro", "team", "enterprise"] as const;

/** Plan tier */
export type Tier = (typeof TIERS)[number];

const isTier = (value: string): value is Tier =>
  (TIERS as readonly string[]).includes(value);

/** The plan tier named by a `tier` value, `free` for any other shape or name */
export const tierValue = (value: EntitlementValue | undefined): Tier => {
  if (typeof value !== "string") return "free";

  const name = value.trim().toLowerCase();

  return isTier(name) ? name : "free";
};

/**
 * A graph capability level: a non-negative integer from a number or a numeric
 * string. Null when absent, blank, boolean, negative, or unparseable, so the
 * caller falls back to the tier's level
 */
export const graphLevelValue = (
  value: EntitlementValue | undefined,
): number | null => {
  let level: number;

  if (typeof value === "number") level = value;
  else if (typeof value === "string" && value.trim() !== "")
    level = Number(value);
  else return null;

  return Number.isInteger(level) && level >= 0 ? level : null;
};
