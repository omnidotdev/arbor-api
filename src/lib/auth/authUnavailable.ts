import { ACCESS_TOKEN_ERROR, AuthenticationError } from "@omnidotdev/providers";

import { describeError } from "lib/idp/deletionTransaction";

/** What a person is told while credentials cannot be checked */
export const AUTH_UNAVAILABLE_MESSAGE =
  "Sign-in is temporarily unavailable, try again shortly";

/**
 * A credential could not be checked: the database or the identity provider did
 * not answer. Never the same as a credential that was refused: every entry
 * point answers "try again" (503), so nobody is signed out, and git does not
 * drop a stored credential, because of an outage
 */
export class AuthUnavailableError extends Error {
  override name = "AuthUnavailableError";

  constructor() {
    super(AUTH_UNAVAILABLE_MESSAGE);
  }
}

/** Whether checking a token ended in an answer: it is not valid */
export const isTokenRefused = (err: unknown): boolean =>
  err instanceof AuthenticationError &&
  err.code !== ACCESS_TOKEN_ERROR.userinfoUnavailable;

/**
 * Log why a credential could not be checked, and give the error to throw. The
 * log never carries the message of an unexpected error, which can hold row
 * values
 */
export const authUnavailable = (err: unknown): AuthUnavailableError => {
  if (err instanceof AuthUnavailableError) return err;
  console.error("[Auth] Could not check a credential", {
    ...describeError(err),
    ...(err instanceof AuthenticationError ? { reason: err.message } : {}),
  });
  return new AuthUnavailableError();
};
