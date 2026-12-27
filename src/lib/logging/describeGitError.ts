import describeError from "lib/logging/describeError";
import gitFailureReason from "lib/logging/gitFailureReason";

/**
 * A failed git operation, as safe to log: what the error is, and why when its
 * text is a known one
 * @see describeError
 */
const describeGitError = (err: unknown): string => {
  const reason = err instanceof Error && gitFailureReason(err.message);

  return [describeError(err), reason].filter(Boolean).join(": ");
};

export default describeGitError;
