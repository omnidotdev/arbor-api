/**
 * A deleted account kept for its work is anonymized in place (see
 * `deleteUserByIdentity`), its email replaced with one on a reserved domain
 * that no real address uses. The domain is what marks the row as deleted
 */
const DELETED_ACCOUNT_EMAIL_DOMAIN = "users.invalid";

/** Email address for an anonymized account, from a random token */
export const deletedAccountEmail = (token: string) =>
  `deleted-${token}@${DELETED_ACCOUNT_EMAIL_DOMAIN}`;

/** SQL `like` pattern matching every anonymized account's email */
export const DELETED_ACCOUNT_EMAIL_PATTERN = `%@${DELETED_ACCOUNT_EMAIL_DOMAIN}`;

/** Whether a user row is a deleted account kept for its work */
export const isDeletedAccount = (user: { email: string }) =>
  user.email.endsWith(`@${DELETED_ACCOUNT_EMAIL_DOMAIN}`);
