import {
  applicationSubmittedSchema,
  applicationSubmittedSchemaRegistration,
  submitApplication,
} from "@omnidotdev/providers/events";

import type {
  ApplicationEmitter,
  ApplicationSubmission,
  SchemaRegistration,
} from "@omnidotdev/providers/events";

/**
 * Shared application submission plus the applicant's Gatekeeper user id.
 *
 * `identityProviderId` is the OIDC `sub` of the verified caller (the local user
 * row's `identityProviderId`), never request input. Bifrost reads it to tie the
 * application to the Omni account instead of looking the user up by email.
 */
interface BetaApplicationSubmission extends ApplicationSubmission {
  identityProviderId: string;
}

/**
 * Emit an `arbor.application.submitted` event carrying the applicant's
 * Gatekeeper user id.
 *
 * The shared `submitApplication` builds a fixed `data` envelope (it drops
 * unknown fields), so the id is merged into the event it emits rather than
 * passed through it. Everything else (event type, non-empty handle, required
 * identity) stays owned by the shared contract.
 */
export const submitBetaApplication = (
  emit: ApplicationEmitter,
  { identityProviderId, ...submission }: BetaApplicationSubmission,
): Promise<unknown> =>
  submitApplication(
    (event) => emit({ ...event, data: { ...event.data, identityProviderId } }),
    submission,
  );

/**
 * Version 2 of the `arbor.application.submitted` payload schema: the shared
 * contract plus an optional `identityProviderId`. Optional so it stays backward
 * compatible with version 1 events.
 */
const applicationSubmittedSchemaV2: Record<string, unknown> = {
  ...applicationSubmittedSchema,
  properties: {
    ...(applicationSubmittedSchema.properties as Record<string, unknown>),
    identityProviderId: { type: "string", minLength: 1 },
  },
};

/**
 * Schema registrations for `arbor.application.submitted`, in order.
 *
 * Vortex treats an existing name and version as already registered (it keeps
 * the stored schema), so the new field ships as version 2. Version 1 is
 * registered first because Vortex only accepts a version whose predecessor
 * exists, which keeps a fresh environment working too.
 */
export const betaApplicationSchemaRegistrations = (
  product: string,
  source: string,
): SchemaRegistration[] => {
  const v1 = applicationSubmittedSchemaRegistration(product, source);
  return [
    v1,
    {
      ...v1,
      version: 2,
      payloadSchema: applicationSubmittedSchemaV2,
      compatibilityMode: "backward",
    },
  ];
};
