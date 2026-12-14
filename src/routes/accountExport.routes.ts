import { Elysia, t } from "elysia";

import {
  arborExportDocument,
  resolveExportSubjects,
} from "lib/accountExport/accountExport.service";
import { checkExportAuth, isUuid } from "lib/accountExport/auth";
import { jsonStream } from "lib/accountExport/jsonStream";
import { logSafeError } from "lib/logging/logSafeError";

import type { ArborExportOptions } from "lib/accountExport/accountExport.service";

export interface AccountExportRouteDeps extends ArborExportOptions {
  /** `ACCOUNT_EXPORT_SERVICE_KEY`, read on every request */
  serviceKey: () => string | undefined;
  /** The export's timestamp */
  now?: () => Date;
}

/**
 * Arbor data export for a person's "Download your data" archive.
 *
 * Called only by Gatekeeper, which builds the archive in the background and
 * has already authenticated the person. Authenticated with
 * `Authorization: Bearer <ACCOUNT_EXPORT_SERVICE_KEY>`, a key only Gatekeeper
 * holds: no session token, access token, or other credential is accepted (a
 * person cannot call this for themself, let alone for anyone else), and with
 * the key unset every call is refused.
 *
 * GET /account-export/:userId?personalWorkspaceId=<organization id>
 *
 * Streams the JSON document as it is read, page by page, so an account of any
 * size is never held in memory; there is no Content-Length. Dependencies are
 * injected (wired in server.ts) so the route is testable without a database or
 * git storage
 */
export const createAccountExportRoutes = (deps: AccountExportRouteDeps) =>
  new Elysia({ prefix: "/account-export" }).get(
    "/:userId",
    async ({ params, query, headers, set }) => {
      const auth = checkExportAuth(headers.authorization, deps.serviceKey());

      if (auth === "unconfigured") {
        console.error(
          "[AccountExport] refused: ACCOUNT_EXPORT_SERVICE_KEY is not set",
        );
        set.status = 503;
        return { error: "Account export is unavailable" };
      }

      if (auth !== "ok") {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { userId } = params;
      const { personalWorkspaceId } = query;

      if (
        !isUuid(userId) ||
        (personalWorkspaceId !== undefined && !isUuid(personalWorkspaceId))
      ) {
        set.status = 400;
        return { error: "Invalid user or workspace id" };
      }

      let subjects: Awaited<ReturnType<typeof resolveExportSubjects>>;
      try {
        subjects = await resolveExportSubjects(
          deps.db,
          userId,
          personalWorkspaceId,
        );
      } catch (error) {
        console.error("[AccountExport] failed:", logSafeError(error));
        set.status = 500;
        return { error: "Account data is unavailable, try again later" };
      }

      const document = arborExportDocument(
        deps,
        subjects,
        deps.now?.() ?? new Date(),
      );

      // A failure once streaming has started cannot change the status, so it
      // errors the stream instead: Gatekeeper sees a broken download, never a
      // silently truncated archive
      const body = jsonStream(document, (error) =>
        console.error(
          "[AccountExport] failed while streaming:",
          logSafeError(error),
        ),
      );

      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    },
    {
      params: t.Object({ userId: t.String() }),
      query: t.Object({ personalWorkspaceId: t.Optional(t.String()) }),
    },
  );
