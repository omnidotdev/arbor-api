import { randomBytes } from "node:crypto";

/**
 * A deleted account's anonymous placeholder (see `lib/idp/deletion`).
 *
 * The placeholder keeps the person's workspace repositories, so its username
 * is the owner segment of their storage paths. It is random rather than
 * derived from the row id, so nobody can predict it and claim (or plant
 * storage at) the path the repositories move to before they get there. It
 * carries nothing about the person (a username can be their email, see
 * `userFromClaims`)
 */

/** Display name a deleted account's remaining work is attributed to */
export const DELETED_USER_NAME = "Deleted user";

/** Domain of a placeholder's email, reserved for documentation, never routed */
const PLACEHOLDER_EMAIL_DOMAIN = "users.invalid";

/** A fresh, unguessable placeholder username */
export const newPlaceholderUsername = () =>
  `deleted-${randomBytes(12).toString("hex")}`;

/** The placeholder's email, derived from its username */
export const placeholderEmail = (username: string) =>
  `${username}@${PLACEHOLDER_EMAIL_DOMAIN}`;

/** Whether a user row is a deleted account's placeholder */
export const isPlaceholderEmail = (email: string | null | undefined) =>
  !!email?.endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`);
