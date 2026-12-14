/**
 * IDP (Identity Provider) webhook handler.
 *
 * Receives organization and user lifecycle events from Gatekeeper.
 * Handles cleanup of app data when organizations or users are deleted.
 *
 * Note: Member management is handled by Gatekeeper.
 * Arbor only needs to handle deletion events for data cleanup.
 */

import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { IDP_WEBHOOK_SECRET } from "lib/config/env.config";
import { verifyHmacSignature } from "lib/crypto";
import { dbPool } from "lib/db/db";
import { organizationTable, userTable } from "lib/db/schema";
import { logSafeError } from "lib/logging/logSafeError";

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

type IdpWebhookPayload = OrganizationDeletedPayload | UserDeletedPayload;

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
        default:
          console.warn(`[IDP Webhook] Unknown event type: ${eventType}`);
      }

      set.status = 200;
      return { received: true };
    } catch (err) {
      console.error(
        "[IDP Webhook] Error processing webhook:",
        logSafeError(err),
      );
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

    // Receipt line: proves the event arrived and the handler ran
    console.info(
      JSON.stringify({
        type: "idp_webhook_processed",
        event: "organization.deleted",
        organizationId,
        organizationsMatched: result.length,
        timestamp: new Date().toISOString(),
      }),
    );
  } catch (err) {
    console.error(
      `[IDP Webhook] Failed to soft-delete organization ${organizationId}:`,
      logSafeError(err),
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
      logSafeError(err),
    );
    throw err;
  }
}

export default idpWebhook;
