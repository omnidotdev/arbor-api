/**
 * Failures git explains with a known text, and what a log says of each. Git's
 * own wording is never repeated, since it names repositories, files and branches
 */
const REASONS: [pattern: RegExp, reason: string][] = [
  [
    /authentication failed|could not read (?:username|password)|returned error: 401/i,
    "authentication failed",
  ],
  [/permission denied|returned error: 403/i, "permission denied"],
  [
    /repository .*not found|does not appear to be a git repository|returned error: 404/i,
    "repository not found",
  ],
  [/not a git repository/i, "not a git repository"],
  [/dubious ownership/i, "repository owned by another user"],
  [/could not resolve host/i, "host not found"],
  [/timed out|timeout was reached/i, "timed out"],
  [
    /failed to connect|couldn't connect|connection refused|connection reset/i,
    "could not connect",
  ],
  [/returned error: 429/i, "rate limited"],
  [/returned error: 5\d\d/i, "server error"],
  [
    /non-fast-forward|fetch first|stale info|cannot lock ref/i,
    "branch has moved",
  ],
  [/pre-receive hook declined|\[remote rejected\]/i, "refused by the remote"],
  [/remote end hung up|early eof|unexpected disconnect/i, "connection dropped"],
  [/couldn't find remote ref|remote branch .* not found/i, "branch not found"],
  [/no space left on device/i, "disk full"],
];

/**
 * Why a git command failed, in a fixed text that is safe to log
 * @param stderr - What git wrote about the failure
 * @returns The reason, or undefined when git's text is not a known one
 */
const gitFailureReason = (stderr: string): string | undefined =>
  REASONS.find(([pattern]) => pattern.test(stderr))?.[1];

export default gitFailureReason;
