import { EXPORTABLE } from "graphile-export";
import { context, lambda, object } from "postgraphile/grafast";
import { extendSchema } from "postgraphile/utils";

import {
  authorizePullRequestStateChange,
  createAuthorizationLookup,
} from "lib/graphql/plugins/authorization/generatedMutationAuthorization";
import describeError from "lib/logging/describeError";
import events from "lib/providers";
import { pullRequestService } from "lib/pullRequest";

import type { PullRequestStateAction } from "lib/pullRequest";
import type { FieldArgs } from "postgraphile/grafast";

/**
 * Custom closePullRequest / reopenPullRequest mutations.
 *
 * The generic updatePullRequest CRUD would let a client set arbitrary columns
 * (including state, mergedAt, author) with no transition rules. These mutations
 * take only the pull request id, authorize the caller (anyone who can write the
 * repository; authorship alone does not count, so an author who lost access
 * cannot keep acting on the pull request), apply the
 * open/closed transition atomically through the service (which refuses to touch
 * a merged pull request), and emit the matching arbor.pull_request.* event.
 *
 * Built with extendSchema + lambda() so the whole flow runs in one step with a
 * guaranteed order, mirroring OpenPullRequest.plugin.ts.
 */

/**
 * Build the Grafast plan for a state-changing pull request mutation. The action
 * decides the transition and the event type; the rest of the flow is shared.
 */
const setStatePlan = (
  action: PullRequestStateAction,
  eventType: `arbor.pull_request.${string}`,
) =>
  EXPORTABLE(
    (
      lambda,
      object,
      context,
      pullRequestService,
      events,
      authorizePullRequestStateChange,
      createAuthorizationLookup,
      action,
      eventType,
    ) =>
      (_$root: any, fieldArgs: FieldArgs) => {
        const $input = fieldArgs.getRaw("input");
        const $db = context().get("db");
        const $observer = context().get("observer");
        const $organizations = context().get("organizations");

        return lambda(
          object({
            input: $input,
            db: $db,
            observer: $observer,
            organizations: $organizations,
          }),
          async (args: any) => {
            const { input, db, observer, organizations } = args;

            // Must be authenticated
            if (!observer) {
              return {
                rowId: null,
                number: null,
                state: null,
                error: "Unauthorized",
              };
            }

            const { pullRequestId } = input;

            // Load the pull request with its repository, for the event
            const pullRequest = await db.query.pullRequestTable.findFirst({
              where: (table: any, { eq }: any) => eq(table.id, pullRequestId),
              with: { repository: true },
            });

            if (!pullRequest?.repository) {
              return {
                rowId: null,
                number: null,
                state: null,
                error: "Pull request not found",
              };
            }

            // Anyone who can write the repository may change its open/closed
            // state, with the same access rules as the generated mutations
            const canAct = await authorizePullRequestStateChange(
              createAuthorizationLookup(db),
              { observerId: observer.id, organizations: organizations ?? [] },
              pullRequestId,
            ).then(
              () => true,
              () => false,
            );

            if (!canAct) {
              return {
                rowId: null,
                number: null,
                state: null,
                error: "Unauthorized",
              };
            }

            const updated = await pullRequestService.setPullRequestState(
              pullRequestId,
              action,
              db,
            );

            // Null means the transition did not apply: the pull request is
            // merged, or already in the target state
            if (!updated) {
              return {
                rowId: null,
                number: null,
                state: null,
                error:
                  action === "close"
                    ? "Pull request cannot be closed"
                    : "Pull request cannot be reopened",
              };
            }

            events
              .emit({
                type: eventType,
                data: {
                  pullRequestId: updated.id,
                  number: updated.number,
                  repositoryId: updated.repositoryId,
                  actorId: observer.id,
                },
                organizationId:
                  pullRequest.repository.organizationId ||
                  pullRequest.repository.ownerId,
                subject: updated.id,
              })
              .catch((err: unknown) =>
                console.warn("[arbor] Event emit failed", describeError(err)),
              );

            return {
              rowId: updated.id,
              number: updated.number,
              state: updated.state,
              error: null,
            };
          },
        );
      },
    [
      lambda,
      object,
      context,
      pullRequestService,
      events,
      authorizePullRequestStateChange,
      createAuthorizationLookup,
      action,
      eventType,
    ],
  );

const SetPullRequestStatePlugin = extendSchema(() => {
  return {
    typeDefs: /* GraphQL */ `
      """
      Input for closing or reopening a pull request.
      """
      input SetPullRequestStateInput {
        """
        The pull request to act on.
        """
        pullRequestId: UUID!
      }

      """
      Payload for the closePullRequest / reopenPullRequest mutations.
      """
      type SetPullRequestStatePayload {
        """
        The affected pull request row id.
        """
        rowId: UUID

        """
        The per-repository pull request number.
        """
        number: Int

        """
        The pull request's state after the change.
        """
        state: String

        """
        Error message if the change failed.
        """
        error: String
      }

      extend type Mutation {
        """
        Close an open pull request without merging it. Requires the repository
        owner, a write/admin collaborator, or the pull request's author. A merged
        pull request cannot be closed.
        """
        closePullRequest(
          input: SetPullRequestStateInput!
        ): SetPullRequestStatePayload

        """
        Reopen a closed pull request. Requires the repository owner, a
        write/admin collaborator, or the pull request's author. A merged pull
        request cannot be reopened.
        """
        reopenPullRequest(
          input: SetPullRequestStateInput!
        ): SetPullRequestStatePayload
      }
    `,

    objects: {
      SetPullRequestStatePayload: {
        plans: {
          rowId: EXPORTABLE(
            (lambda) => ($payload: any) =>
              lambda($payload, (p) => (p as any)?.rowId ?? null),
            [lambda],
          ),
          number: EXPORTABLE(
            (lambda) => ($payload: any) =>
              lambda($payload, (p) => (p as any)?.number ?? null),
            [lambda],
          ),
          state: EXPORTABLE(
            (lambda) => ($payload: any) =>
              lambda($payload, (p) => (p as any)?.state ?? null),
            [lambda],
          ),
          error: EXPORTABLE(
            (lambda) => ($payload: any) =>
              lambda($payload, (p) => (p as any)?.error ?? null),
            [lambda],
          ),
        },
      },

      Mutation: {
        plans: {
          closePullRequest: setStatePlan("close", "arbor.pull_request.closed"),
          reopenPullRequest: setStatePlan(
            "reopen",
            "arbor.pull_request.reopened",
          ),
        },
      },
    },
  };
});

export default SetPullRequestStatePlugin;
