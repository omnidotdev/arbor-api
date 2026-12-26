/**
 * IDP (Identity Provider) webhook handler.
 *
 * Receives organization, membership, and user lifecycle events from
 * Gatekeeper, delivered by Vortex. Handles cleanup of app data when
 * organizations or users are deleted, and drops a member's mirrored
 * membership the moment they leave a workspace.
 *
 * Note: Member management is handled by Gatekeeper. Arbor keeps only a mirror
 * of membership (see `lib/auth/organizationMembership`), which these events
 * keep current between syncs.
 */

import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";

import {
  removeOrganizationMembership,
  removeOrganizationMemberships,
} from "lib/auth/organizationMembership";
import { IDP_WEBHOOK_SECRET } from "lib/config/env.config";
import { verifyHmacSignature } from "lib/crypto";
import { dbPool } from "lib/db/db";
import { organizationTable } from "lib/db/schema";
import { deleteUserByIdentity, describeError } from "lib/idp/deletion";

import type { UserDeletionResult } from "lib/idp/deletion";

interface OrganizationDeletedPayload {
  eventType: "organization.deleted";
  organizationId: string;
  deletedAt: string;
  timestamp: string;
}

interface UserDeletedPayload {
  eventType: "user.deleted";
  userId: string;
  deletedAt: string;
  timestamp: string;
}

interface MemberRemovedPayload {
  eventType: "member.removed";
  /** The workspace, as its identity-provider id */
  organizationId: string;
  /** The departed member, as their identity-provider id */
  userId: string;
  timestamp: string;
}

type IdpWebhookPayload =
  | OrganizationDeletedPayload
  | UserDeletedPayload
  | MemberRemovedPayload;

/** What the receiver does with each event; seams for tests */
export interface IdpWebhookOptions {
  /** Shared signing secret; unset refuses every delivery */
  secret: string | undefined;
  /** Handle a deleted workspace; must be safe to repeat */
  onOrganizationDeleted: (payload: OrganizationDeletedPayload) => Promise<void>;
  /** Remove a deleted account; must be safe to repeat */
  onUserDeleted: (userId: string) => Promise<UserDeletionResult>;
  /** Drop a departed member's mirrored membership; must be safe to repeat */
  onMemberRemoved: (payload: MemberRemovedPayload) => Promise<void>;
}

/** A non-empty identity provider id */
const isId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/**
 * An identity provider user id. Gatekeeper user ids are UUIDs, and Arbor
 * stores them in a uuid column, so anything else would fail the query (and
 * be retried forever) rather than match nothing
 */
const isUserId = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/**
 * IDP webhook receiver.
 * Receives organization and user lifecycle events from the identity provider.
 * A delivery that fails here is answered with an error so Vortex retries it;
 * every handler is idempotent, so a retry or a duplicate is harmless
 */
export const createIdpWebhook = ({
  secret,
  onOrganizationDeleted,
  onUserDeleted,
  onMemberRemoved,
}: IdpWebhookOptions) =>
  new Elysia().post(
    "/idp",
    async ({ body: rawBody, headers, set }) => {
      const signature = headers["x-idp-signature"];
      const eventType = headers["x-idp-event"];

      // Fail closed: without a configured secret the caller cannot be
      // authenticated, so reject rather than process an unverified webhook
      if (!secret) {
        console.warn(
          "IDP_WEBHOOK_SECRET not set, rejecting unverifiable webhook",
        );
        set.status = 503;
        return { error: "Webhook secret not configured" };
      }

      if (!signature) {
        set.status = 401;
        return { error: "Missing signature" };
      }

      if (!verifyHmacSignature(rawBody, signature, secret)) {
        set.status = 401;
        return { error: "Invalid signature" };
      }

      let body: IdpWebhookPayload | null;
      try {
        body = JSON.parse(rawBody) as IdpWebhookPayload | null;
      } catch {
        body = null;
      }

      if (!body || typeof body !== "object" || Array.isArray(body)) {
        set.status = 400;
        return { error: "Invalid body" };
      }

      try {
        switch (body.eventType) {
          case "organization.deleted":
            if (!isId(body.organizationId)) {
              set.status = 400;
              return { error: "Invalid organizationId" };
            }
            await onOrganizationDeleted(body);
            break;
          case "user.deleted": {
            if (!isUserId(body.userId)) {
              set.status = 400;
              return { error: "Invalid userId" };
            }
            const result = await onUserDeleted(body.userId);
            // Receipt line: proves the event arrived and the handler ran
            // (idempotent, so a redelivery logs `usersDeleted: 0`). Only
            // opaque ids and counts, never PII
            console.info(
              JSON.stringify({
                type: "idp_webhook_processed",
                event: "user.deleted",
                userId: body.userId,
                usersDeleted: result.deleted,
                anonymized: result.anonymized,
                repositoriesDeleted: result.repositoriesDeleted,
                workspaceRepositoriesKept: result.workspaceRepositoriesKept,
                workspaceProjectsKept: result.workspaceProjectsKept,
                timestamp: new Date().toISOString(),
              }),
            );
            break;
          }
          case "member.removed":
            // Missing ids are acknowledged and ignored (see
            // handleMemberRemoved); a user id that is not one is refused
            if (isId(body.userId) && !isUserId(body.userId)) {
              set.status = 400;
              return { error: "Invalid userId" };
            }
            await onMemberRemoved(body);
            break;
          default:
            console.warn(`[IDP Webhook] Unknown event type: ${eventType}`);
        }
      } catch (err) {
        console.error("[IDP Webhook] Error processing webhook, will retry", {
          event: body.eventType,
          ...describeError(err),
        });
        set.status = 500;
        return { error: "Internal Server Error" };
      }

      set.status = 200;
      return { received: true };
    },
    {
      // The signature covers the exact bytes sent, so the body is read raw
      parse: "text",
      body: t.String(),
      headers: t.Object({
        "x-idp-signature": t.Optional(t.String()),
        "x-idp-event": t.Optional(t.String()),
      }),
    },
  );

/**
 * Handle organization deleted event.
 * Soft-deletes the organization record. Cascading deletes will clean up repositories.
 */
async function handleOrganizationDeleted(
  payload: OrganizationDeletedPayload,
): Promise<void> {
  const { organizationId, deletedAt } = payload;

  try {
    // Soft-delete the organization by idpOrganizationId
    const result = await dbPool
      .update(organizationTable)
      .set({
        deletedAt: new Date(deletedAt),
        deletionReason: "IDP organization deleted",
        updatedAt: new Date().toISOString(),
      })
      .where(eq(organizationTable.idpOrganizationId, organizationId))
      .returning({ id: organizationTable.id });

    // Its repositories stop being visible to former members at once
    const membershipsRemoved = await removeOrganizationMemberships(
      dbPool,
      result.map((organization) => organization.id),
    );

    // Receipt line: proves the event arrived and the handler ran
    console.info(
      JSON.stringify({
        type: "idp_webhook_processed",
        event: "organization.deleted",
        organizationId,
        organizationsMatched: result.length,
        membershipsRemoved,
        timestamp: new Date().toISOString(),
      }),
    );
  } catch (err) {
    console.error(
      `[IDP Webhook] Failed to soft-delete organization ${organizationId}:`,
      describeError(err),
    );
    throw err;
  }
}

/** When an event says it happened, as ISO 8601, or null when it carries no readable time */
const eventTime = (timestamp: unknown): string | null => {
  const parsed =
    typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
};

/**
 * Handle member removed event.
 * Deletes the departed member's mirrored membership of that one workspace, so
 * its private repositories stop being visible to them at once rather than at
 * their next sign-in. Ordered by the event's own time, so a removal replayed
 * or delivered after the member rejoined leaves the newer membership alone.
 * Idempotent: a redelivery deletes nothing
 */
async function handleMemberRemoved(
  payload: MemberRemovedPayload,
): Promise<void> {
  const { organizationId, userId } = payload;

  if (
    typeof organizationId !== "string" ||
    !organizationId ||
    typeof userId !== "string" ||
    !userId
  ) {
    console.warn("[IDP Webhook] member.removed without a workspace or member");
    return;
  }

  // Without a readable time, order the removal at receipt: that can only
  // remove more, and a membership removed wrongly returns at the member's next
  // session sync
  const stated = eventTime(payload.timestamp);
  if (!stated) {
    console.warn(
      "[IDP Webhook] member.removed without a readable time, ordered at receipt",
    );
  }
  const removedAt = stated ?? new Date().toISOString();

  try {
    const membershipsRemoved = await removeOrganizationMembership(dbPool, {
      idpOrganizationId: organizationId,
      identityProviderId: userId,
      removedAt,
    });

    // Receipt line: proves the event arrived and the handler ran
    console.info(
      JSON.stringify({
        type: "idp_webhook_processed",
        event: "member.removed",
        organizationId,
        userId,
        membershipsRemoved,
        removedAt,
        timestamp: new Date().toISOString(),
      }),
    );
  } catch (err) {
    console.error(
      `[IDP Webhook] Failed to remove membership of ${userId} in ${organizationId}:`,
      describeError(err),
    );
    throw err;
  }
}

const idpWebhook = createIdpWebhook({
  secret: IDP_WEBHOOK_SECRET,
  onOrganizationDeleted: handleOrganizationDeleted,
  onUserDeleted: (userId) => deleteUserByIdentity(dbPool, userId),
  onMemberRemoved: handleMemberRemoved,
});

export default idpWebhook;
