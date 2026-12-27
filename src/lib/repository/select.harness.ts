type Row = Record<string, unknown>;

/**
 * `select` of a stub database: the user it asks for is active, no path leads
 * to anyone else's repository, and a repository read under its lock is `row`
 */
export const stubSelect =
  (row: () => Row | null | undefined = () => null) =>
  (fields: Row) => {
    const answer = (): Row[] => {
      if ("email" in fields)
        return [{ username: "alice", email: "alice@example.com" }];
      const found = "storageKey" in fields ? row() : null;
      return found ? [found] : [];
    };
    const where = () => ({
      for: async () => answer(),
      limit: async () => answer(),
    });
    return { from: () => ({ where, innerJoin: () => ({ where }) }) };
  };
