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
import { organizationTable, userTable } from "lib/db/schema";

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

/**
 * IDP webhook receiver.
 * Receives organization and user lifecycle events from the identity provider.
 */
const idpWebhook = new Elysia().post(
  "/idp",
  async ({ request, headers, set }) => {
    const signature = headers["x-idp-signature"];
    const eventType = headers["x-idp-event"];

    try {
      const rawBody = await request.text();

      // Fail closed: without a configured secret the caller cannot be
      // authenticated, so reject rather than process an unverified webhook
      if (!IDP_WEBHOOK_SECRET) {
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

      if (!verifyHmacSignature(rawBody, signature, IDP_WEBHOOK_SECRET)) {
        set.status = 401;
        return { error: "Invalid signature" };
      }

      const body = JSON.parse(rawBody) as IdpWebhookPayload;

      switch (body.eventType) {
        case "organization.deleted":
          await handleOrganizationDeleted(body);
          break;
        case "user.deleted":
          await handleUserDeleted(body);
          break;
        case "member.removed":
          await handleMemberRemoved(body);
          break;
        default:
          console.warn(`[IDP Webhook] Unknown event type: ${eventType}`);
      }

      set.status = 200;
      return { received: true };
    } catch (err) {
      console.error("[IDP Webhook] Error processing webhook:", err);
      set.status = 500;
      return { error: "Internal Server Error" };
    }
  },
  {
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
      err,
    );
    throw err;
  }
}

/**
 * Handle user deleted event.
 * Deletes the local user record.
 * Cascading deletes will clean up repositories, collaborators, etc.
 */
async function handleUserDeleted(payload: UserDeletedPayload): Promise<void> {
  const { userId } = payload;

  try {
    // Delete the user by their IDP identity
    const result = await dbPool
      .delete(userTable)
      .where(eq(userTable.identityProviderId, userId))
      .returning({ id: userTable.id });

    // Receipt line: proves the event arrived and the handler ran (idempotent,
    // so a redelivery for an already-deleted user logs `usersDeleted: 0`)
    console.info(
      JSON.stringify({
        type: "idp_webhook_processed",
        event: "user.deleted",
        userId,
        usersDeleted: result.length,
        timestamp: new Date().toISOString(),
      }),
    );
  } catch (err) {
    console.error(
      `[IDP Webhook] Failed to delete user for IDP user ${userId}:`,
      err,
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
      err,
    );
    throw err;
  }
}

export default idpWebhook;
