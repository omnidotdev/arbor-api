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

/**
 * Whether a value is safe as one storage path segment: non-empty, not `.` or
 * `..`, and free of path separators and NUL. Owner segments are usernames,
 * which can be email addresses, so this is deliberately looser than
 * `SLUG_PATTERN` and only rules out what could leave the segment
 */
export const isSafePathSegment = (segment: unknown): segment is string =>
  typeof segment === "string" &&
  segment.length > 0 &&
  segment !== "." &&
  segment !== ".." &&
  !/[/\\\0]/.test(segment);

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
  if (!isSafePathSegment(owner) || !isSafePathSegment(repo)) {
    throw new InvalidRepositoryPathError();
  }
};
