/**
 * Test support: give a stub database what `upsertActiveUser` and the lookup
 * before it use. No user exists yet and no account was deleted, so the stub's
 * own `insert` answers. The guard itself is tested on a real Postgres
 * (`lib/idp/deletedIdentity.integration.test.ts`)
 */
export const withDeletedIdentityGuard = <T extends object>(db: T) => {
  const guarded = {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [] }) }),
    }),
    ...db,
    update: () => ({
      set: () => ({ where: () => ({ returning: async () => [] }) }),
    }),
    transaction: (work: (tx: object) => unknown) =>
      work({
        ...guarded,
        execute: async () => ({ rows: [{ isolation: "read committed" }] }),
        select: () => ({
          from: () => ({ where: () => ({ limit: async () => [] }) }),
        }),
      }),
  };
  return guarded;
};
