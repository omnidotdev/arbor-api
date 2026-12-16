/**
 * Mutations a first-party product runs with its own read-only token to manage
 * its repository grants. The read-only guard lets exactly these through for a
 * product (see `isProductControlOperation`); each authorizes the caller itself
 */
export const PRODUCT_CONTROL_MUTATIONS: ReadonlySet<string> = new Set([
  "grantRepositoryToProduct",
  "revokeProductRepositoryGrant",
  "mintProductRepositoryToken",
]);
