/**
 * A repository slug: a plain URL-friendly identifier, starting with a letter
 * or digit, that can never hold a path separator or be a traversal segment.
 * Slugs build the storage path ({repositoriesPath}/{owner}/{slug}.git), so
 * every path that creates or renames a repository checks this first
 */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

/** Whether a slug is valid for a new or renamed repository */
export const isValidRepositorySlug = (slug: unknown): slug is string =>
  typeof slug === "string" && SLUG_PATTERN.test(slug);

/** A repository id in its canonical lowercase form */
export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The git backend keeps its hooks beside the owner directories, under this
 * name, so no owner may be called it (arbor-git `HOOKS_DIR`)
 */
const GIT_BACKEND_HOOKS_DIR = ".arbor-hooks";

/**
 * Whether a value is safe as one storage path segment: non-empty, not `.` or
 * `..`, not the git backend's hooks directory, and free of path separators
 * and NUL. Owner segments are usernames,
 * which can be email addresses, so this is deliberately looser than
 * `SLUG_PATTERN` and only rules out what could leave the segment
 */
export const isSafePathSegment = (segment: unknown): segment is string =>
  typeof segment === "string" &&
  segment.length > 0 &&
  segment !== "." &&
  segment !== ".." &&
  segment !== GIT_BACKEND_HOOKS_DIR &&
  !/[/\\\0]/.test(segment);

/**
 * The owner segment that holds repositories stored under their id
 * (`_id/<repository id>.git`, arbor-git `ID_OWNER`)
 */
export const ID_STORAGE_OWNER = "_id";

/**
 * Whether an owner and name can address repository storage: two safe path
 * segments, and under `_id` only a repository id, so nothing but a repository
 * keyed on its id is ever read or written there
 */
export const isSafeRepositoryPath = (owner: unknown, repo: unknown): boolean =>
  isSafePathSegment(owner) &&
  isSafePathSegment(repo) &&
  (owner !== ID_STORAGE_OWNER || UUID_PATTERN.test(repo));

/** A repository path that would leave its owner's directory */
export class InvalidRepositoryPathError extends Error {
  constructor() {
    super("Invalid repository path");
    this.name = "InvalidRepositoryPathError";
  }
}

/**
 * Check a repository's owner and slug are safe storage path segments, for the
 * paths that hand them to the arbor-git backend rather than build a local
 * path. Throws `InvalidRepositoryPathError` otherwise
 */
export const assertRepositoryPathSegments = (owner: string, repo: string) => {
  if (!isSafeRepositoryPath(owner, repo)) {
    throw new InvalidRepositoryPathError();
  }
};
