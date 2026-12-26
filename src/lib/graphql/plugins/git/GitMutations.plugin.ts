import { eq } from "drizzle-orm";
import { EXPORTABLE } from "graphile-export";
import { context, lambda, object } from "postgraphile/grafast";
import { extendSchema } from "postgraphile/utils";

import {
  administersRepository,
  toRepositoryOwnership,
} from "lib/auth/repositoryAuthority";
import { evaluatePullRequestMergeGate } from "lib/branchProtection/pullRequestMergeGate";
import { dbPool } from "lib/db/db";
import { pullRequestTable } from "lib/db/schema";
import {
  gitService,
  parseRefName,
  repositoryService,
  resolveStorageOwner,
} from "lib/git";
import { storagePathPending } from "lib/idp/storageTasks";
import events from "lib/providers";

import type { FieldArgs } from "postgraphile/grafast";

/**
 * Git mutations plugin.
 *
 * Provides mutations for:
 * - initializeRepository: Initialize git storage after DB record created
 * - createRef: Create a new branch or tag
 * - deleteRef: Delete a branch or tag
 */
const GitMutationsPlugin = extendSchema((_build) => {
  return {
    typeDefs: /* GraphQL */ `
      """
      Input for initializing a repository's git storage.
      """
      input InitializeRepositoryInput {
        """
        The repository ID.
        """
        repositoryId: UUID!
      }

      """
      Payload for initializeRepository mutation.
      """
      type InitializeRepositoryPayload {
        """
        Whether the initialization was successful.
        """
        success: Boolean!

        """
        The repository that was initialized.
        """
        repository: Repository

        """
        Error message if initialization failed.
        """
        error: String
      }

      """
      Input for creating a new ref.
      """
      input CreateRefInput {
        """
        The repository ID.
        """
        repositoryId: UUID!

        """
        The fully qualified ref name (e.g., "refs/heads/feature-branch").
        """
        name: String!

        """
        The SHA or ref to point to.
        """
        oid: String!
      }

      """
      Payload for createRef mutation.
      """
      type CreateRefPayload {
        """
        The created ref.
        """
        ref: Ref

        """
        Error message if creation failed.
        """
        error: String
      }

      """
      Input for deleting a ref.
      """
      input DeleteRefInput {
        """
        The repository ID.
        """
        repositoryId: UUID!

        """
        The fully qualified ref name (e.g., "refs/heads/feature-branch").
        """
        name: String!
      }

      """
      Payload for deleteRef mutation.
      """
      type DeleteRefPayload {
        """
        Whether the deletion was successful.
        """
        success: Boolean!

        """
        Error message if deletion failed.
        """
        error: String
      }

      """
      Input for merging a pull request.
      """
      input MergePullRequestInput {
        """
        The pull request ID.
        """
        pullRequestId: UUID!

        """
        Optional custom commit message. If not provided, a default message is used.
        """
        commitMessage: String
      }

      """
      Payload for mergePullRequest mutation.
      """
      type MergePullRequestPayload {
        """
        Whether the merge was successful.
        """
        success: Boolean!

        """
        The merge commit SHA.
        """
        mergeCommitSha: String

        """
        Error message if merge failed.
        """
        error: String
      }

      extend type Mutation {
        """
        Initialize git storage for a repository.
        Called after the repository record is created in the database.
        """
        initializeRepository(
          input: InitializeRepositoryInput!
        ): InitializeRepositoryPayload

        """
        Create a new ref (branch or tag).
        """
        createRef(input: CreateRefInput!): CreateRefPayload

        """
        Delete a ref (branch or tag).
        """
        deleteRef(input: DeleteRefInput!): DeleteRefPayload

        """
        Merge a pull request into its target branch.
        Requires write access to the repository.
        """
        mergePullRequest(input: MergePullRequestInput!): MergePullRequestPayload
      }
    `,

    objects: {
      InitializeRepositoryPayload: {
        plans: {
          success: EXPORTABLE(
            (lambda) => ($payload: any) => {
              return lambda($payload, (p) => (p as any)?.success ?? false);
            },
            [lambda],
          ),
          repository: EXPORTABLE(
            (lambda) => ($payload: any) => {
              return lambda($payload, (p) => (p as any)?.repository ?? null);
            },
            [lambda],
          ),
          error: EXPORTABLE(
            (lambda) => ($payload: any) => {
              return lambda($payload, (p) => (p as any)?.error ?? null);
            },
            [lambda],
          ),
        },
      },

      CreateRefPayload: {
        plans: {
          ref: EXPORTABLE(
            (lambda) => ($payload: any) => {
              return lambda($payload, (p) => (p as any)?.ref ?? null);
            },
            [lambda],
          ),
          error: EXPORTABLE(
            (lambda) => ($payload: any) => {
              return lambda($payload, (p) => (p as any)?.error ?? null);
            },
            [lambda],
          ),
        },
      },

      DeleteRefPayload: {
        plans: {
          success: EXPORTABLE(
            (lambda) => ($payload: any) => {
              return lambda($payload, (p) => (p as any)?.success ?? false);
            },
            [lambda],
          ),
          error: EXPORTABLE(
            (lambda) => ($payload: any) => {
              return lambda($payload, (p) => (p as any)?.error ?? null);
            },
            [lambda],
          ),
        },
      },

      MergePullRequestPayload: {
        plans: {
          success: EXPORTABLE(
            (lambda) => ($payload: any) => {
              return lambda($payload, (p) => (p as any)?.success ?? false);
            },
            [lambda],
          ),
          mergeCommitSha: EXPORTABLE(
            (lambda) => ($payload: any) => {
              return lambda(
                $payload,
                (p) => (p as any)?.mergeCommitSha ?? null,
              );
            },
            [lambda],
          ),
          error: EXPORTABLE(
            (lambda) => ($payload: any) => {
              return lambda($payload, (p) => (p as any)?.error ?? null);
            },
            [lambda],
          ),
        },
      },

      Mutation: {
        plans: {
          initializeRepository: EXPORTABLE(
            (
              lambda,
              object,
              context,
              repositoryService,
              resolveStorageOwner,
              administersRepository,
              toRepositoryOwnership,
              storagePathPending,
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

                    if (!observer) {
                      return {
                        success: false,
                        repository: null,
                        error: "Unauthorized",
                      };
                    }

                    const { repositoryId } = input;

                    const repository = await db.query.repositoryTable.findFirst(
                      {
                        where: (table: any, { eq }: any) =>
                          eq(table.id, repositoryId),
                        with: {
                          owner: true,
                          organization: true,
                          collaborators: {
                            where: (table: any, { eq }: any) =>
                              eq(table.userId, observer.id),
                          },
                        },
                      },
                    );

                    if (!repository) {
                      return {
                        success: false,
                        repository: null,
                        error: "Repository not found",
                      };
                    }

                    // The owner while still a member (for a workspace
                    // repository), a workspace owner or admin, or an admin
                    // collaborator
                    const administers = administersRepository(
                      toRepositoryOwnership(repository),
                      observer.id,
                      organizations ?? [],
                    );
                    const isAdmin = repository.collaborators?.some(
                      (c: any) => c.permission === "admin",
                    );

                    if (!administers && !isAdmin) {
                      return {
                        success: false,
                        repository: null,
                        error: "Unauthorized",
                      };
                    }

                    // Storage is keyed by the owning user's username, for
                    // organization repositories too
                    const ownerSlug = await resolveStorageOwner(repository, db);

                    if (!ownerSlug) {
                      return {
                        success: false,
                        repository: null,
                        error: "Invalid owner",
                      };
                    }

                    // Storage a deletion has not finished removing or moving
                    // away would otherwise become this repository's history
                    if (
                      await storagePathPending(db, ownerSlug, repository.slug)
                    ) {
                      return {
                        success: false,
                        repository: null,
                        error:
                          "This repository name is not available yet. Try again in a few minutes.",
                      };
                    }

                    const success = await repositoryService.init(
                      ownerSlug,
                      repository.slug,
                    );

                    if (!success) {
                      return {
                        success: false,
                        repository: null,
                        error: "Failed to initialize repository",
                      };
                    }

                    return { success: true, repository, error: null };
                  },
                );
              },
            [
              lambda,
              object,
              context,
              repositoryService,
              resolveStorageOwner,
              administersRepository,
              toRepositoryOwnership,
              storagePathPending,
            ],
          ),

          createRef: EXPORTABLE(
            (
              lambda,
              object,
              context,
              repositoryService,
              gitService,
              events,
              parseRefName,
              resolveStorageOwner,
              administersRepository,
              toRepositoryOwnership,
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

                    if (!observer) {
                      return { ref: null, error: "Unauthorized" };
                    }

                    const { repositoryId, name, oid } = input;

                    if (
                      !name.startsWith("refs/heads/") &&
                      !name.startsWith("refs/tags/")
                    ) {
                      return {
                        ref: null,
                        error:
                          "Ref name must start with refs/heads/ or refs/tags/",
                      };
                    }

                    const repository = await db.query.repositoryTable.findFirst(
                      {
                        where: (table: any, { eq }: any) =>
                          eq(table.id, repositoryId),
                        with: {
                          owner: true,
                          organization: true,
                          collaborators: {
                            where: (table: any, { eq }: any) =>
                              eq(table.userId, observer.id),
                          },
                        },
                      },
                    );

                    if (!repository) {
                      return { ref: null, error: "Repository not found" };
                    }

                    // The owner while still a member (for a workspace
                    // repository), or a workspace owner or admin
                    const administers = administersRepository(
                      toRepositoryOwnership(repository),
                      observer.id,
                      organizations ?? [],
                    );
                    const hasWriteAccess = repository.collaborators?.some(
                      (c: any) =>
                        c.permission === "admin" || c.permission === "write",
                    );

                    if (!administers && !hasWriteAccess) {
                      return { ref: null, error: "Unauthorized" };
                    }

                    // Storage is keyed by the owning user's username, for
                    // organization repositories too
                    const ownerSlug = await resolveStorageOwner(repository, db);

                    if (!ownerSlug) {
                      return { ref: null, error: "Invalid owner" };
                    }

                    const exists = await repositoryService.exists(
                      ownerSlug,
                      repository.slug,
                    );
                    if (!exists) {
                      return { ref: null, error: "Repository not initialized" };
                    }

                    // A refs/tags/* name creates a tag, never a branch
                    const parsed = parseRefName(name);
                    if (!parsed) {
                      return { ref: null, error: "Invalid ref name" };
                    }
                    const prefix =
                      parsed.kind === "branch" ? "refs/heads/" : "refs/tags/";
                    const shortName = parsed.shortName;

                    const success = await gitService.createRef(
                      ownerSlug,
                      repository.slug,
                      name,
                      oid,
                    );

                    if (!success) {
                      return { ref: null, error: "Failed to create ref" };
                    }

                    const sha = await gitService.resolveRef(
                      ownerSlug,
                      repository.slug,
                      name,
                    );

                    events
                      .emit({
                        type: "arbor.ref.created",
                        data: {
                          repositoryId,
                          ref: name,
                          oid: sha || oid,
                        },
                        organizationId:
                          repository.organizationId || repository.ownerId,
                        subject: repositoryId,
                      })
                      .catch((err) =>
                        console.warn("[arbor] Event emit failed", err),
                      );

                    return {
                      ref: {
                        prefix,
                        name: shortName,
                        sha: sha || oid,
                        owner: ownerSlug,
                        repo: repository.slug,
                      },
                      error: null,
                    };
                  },
                );
              },
            [
              lambda,
              object,
              context,
              repositoryService,
              gitService,
              events,
              parseRefName,
              resolveStorageOwner,
              administersRepository,
              toRepositoryOwnership,
            ],
          ),

          deleteRef: EXPORTABLE(
            (
              lambda,
              object,
              context,
              repositoryService,
              gitService,
              events,
              parseRefName,
              resolveStorageOwner,
              administersRepository,
              toRepositoryOwnership,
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

                    if (!observer) {
                      return { success: false, error: "Unauthorized" };
                    }

                    const { repositoryId, name } = input;

                    if (
                      !name.startsWith("refs/heads/") &&
                      !name.startsWith("refs/tags/")
                    ) {
                      return {
                        success: false,
                        error:
                          "Ref name must start with refs/heads/ or refs/tags/",
                      };
                    }

                    const repository = await db.query.repositoryTable.findFirst(
                      {
                        where: (table: any, { eq }: any) =>
                          eq(table.id, repositoryId),
                        with: {
                          owner: true,
                          organization: true,
                          collaborators: {
                            where: (table: any, { eq }: any) =>
                              eq(table.userId, observer.id),
                          },
                        },
                      },
                    );

                    if (!repository) {
                      return { success: false, error: "Repository not found" };
                    }

                    // The owner while still a member (for a workspace
                    // repository), or a workspace owner or admin
                    const administers = administersRepository(
                      toRepositoryOwnership(repository),
                      observer.id,
                      organizations ?? [],
                    );
                    const hasWriteAccess = repository.collaborators?.some(
                      (c: any) =>
                        c.permission === "admin" || c.permission === "write",
                    );

                    if (!administers && !hasWriteAccess) {
                      return { success: false, error: "Unauthorized" };
                    }

                    // Storage is keyed by the owning user's username, for
                    // organization repositories too
                    const ownerSlug = await resolveStorageOwner(repository, db);

                    if (!ownerSlug) {
                      return { success: false, error: "Invalid owner" };
                    }

                    const exists = await repositoryService.exists(
                      ownerSlug,
                      repository.slug,
                    );
                    if (!exists) {
                      return {
                        success: false,
                        error: "Repository not initialized",
                      };
                    }

                    const parsed = parseRefName(name);
                    if (!parsed) {
                      return { success: false, error: "Invalid ref name" };
                    }

                    if (
                      parsed.kind === "branch" &&
                      parsed.shortName === repository.defaultBranch
                    ) {
                      return {
                        success: false,
                        error: "Cannot delete the default branch",
                      };
                    }

                    // A refs/tags/* name deletes only the tag, never a
                    // same-named branch
                    const success = await gitService.deleteRef(
                      ownerSlug,
                      repository.slug,
                      name,
                    );

                    if (!success) {
                      return { success: false, error: "Failed to delete ref" };
                    }

                    events
                      .emit({
                        type: "arbor.ref.deleted",
                        data: { repositoryId, ref: name },
                        organizationId:
                          repository.organizationId || repository.ownerId,
                        subject: repositoryId,
                      })
                      .catch((err) =>
                        console.warn("[arbor] Event emit failed", err),
                      );

                    return { success: true, error: null };
                  },
                );
              },
            [
              lambda,
              object,
              context,
              repositoryService,
              gitService,
              events,
              parseRefName,
              resolveStorageOwner,
              administersRepository,
              toRepositoryOwnership,
            ],
          ),

          mergePullRequest: EXPORTABLE(
            (
              lambda,
              object,
              context,
              repositoryService,
              gitService,
              dbPool,
              pullRequestTable,
              eq,
              events,
              resolveStorageOwner,
              evaluatePullRequestMergeGate,
              administersRepository,
              toRepositoryOwnership,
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

                    if (!observer) {
                      return {
                        success: false,
                        mergeCommitSha: null,
                        error: "Unauthorized",
                      };
                    }

                    const { pullRequestId, commitMessage } = input;

                    // Fetch the pull request with repository and collaborators
                    const pullRequest =
                      await db.query.pullRequestTable.findFirst({
                        where: (table: any, { eq }: any) =>
                          eq(table.id, pullRequestId),
                        with: {
                          repository: {
                            with: {
                              owner: true,
                              organization: true,
                              collaborators: {
                                where: (table: any, { eq }: any) =>
                                  eq(table.userId, observer.id),
                              },
                            },
                          },
                          author: true,
                        },
                      });

                    if (!pullRequest) {
                      return {
                        success: false,
                        mergeCommitSha: null,
                        error: "Pull request not found",
                      };
                    }

                    // Check if PR is in a mergeable state
                    if (pullRequest.state !== "open") {
                      return {
                        success: false,
                        mergeCommitSha: null,
                        error: `Pull request is ${pullRequest.state}, not open`,
                      };
                    }

                    const repository = pullRequest.repository;

                    // Check write access
                    // The owner while still a member (for a workspace
                    // repository), or a workspace owner or admin
                    const administers = administersRepository(
                      toRepositoryOwnership(repository),
                      observer.id,
                      organizations ?? [],
                    );
                    const hasWriteAccess = repository.collaborators?.some(
                      (c: any) =>
                        c.permission === "admin" || c.permission === "write",
                    );

                    if (!administers && !hasWriteAccess) {
                      return {
                        success: false,
                        mergeCommitSha: null,
                        error: "Unauthorized - requires write access",
                      };
                    }

                    // Storage is keyed by the owning user's username, for
                    // organization repositories too
                    const ownerSlug = await resolveStorageOwner(repository, db);

                    if (!ownerSlug) {
                      return {
                        success: false,
                        mergeCommitSha: null,
                        error: "Invalid repository owner",
                      };
                    }

                    // Check repository exists on disk
                    const exists = await repositoryService.exists(
                      ownerSlug,
                      repository.slug,
                    );
                    if (!exists) {
                      return {
                        success: false,
                        mergeCommitSha: null,
                        error: "Repository not initialized",
                      };
                    }

                    // Enforce the target branch's protection rules (required
                    // approvals and passing checks), the same policy a stack
                    // merge is held to
                    const protection = await evaluatePullRequestMergeGate(db, {
                      pullRequestId,
                      repositoryId: repository.id,
                      targetBranch: pullRequest.targetBranch,
                    });
                    if (!protection.allowed) {
                      return {
                        success: false,
                        mergeCommitSha: null,
                        error: `Branch is protected: ${protection.reasons.join("; ")}`,
                      };
                    }

                    // Build merge commit message
                    const defaultMessage = `Merge pull request #${pullRequest.number} from ${pullRequest.sourceBranch}\n\n${pullRequest.title}`;
                    const mergeMessage = commitMessage || defaultMessage;

                    // Perform the merge
                    const mergeResult = await gitService.merge(
                      ownerSlug,
                      repository.slug,
                      pullRequest.sourceBranch,
                      pullRequest.targetBranch,
                      {
                        name: observer.username || observer.email || "Unknown",
                        email: observer.email || "unknown@arbor.dev",
                      },
                      mergeMessage,
                    );

                    if (!mergeResult.sha) {
                      return {
                        success: false,
                        mergeCommitSha: null,
                        error: mergeResult.error || "Merge failed",
                      };
                    }

                    // Update the pull request in the database
                    const now = new Date();
                    await dbPool
                      .update(pullRequestTable)
                      .set({
                        state: "merged",
                        mergeCommitSha: mergeResult.sha,
                        mergedAt: now, // Date type (plain timestamp())
                        mergedById: observer.id,
                        updatedAt: now.toISOString(), // String type (mode: "string")
                      })
                      .where(eq(pullRequestTable.id, pullRequestId));

                    events
                      .emit({
                        type: "arbor.pull_request.merged",
                        data: {
                          pullRequestId,
                          mergeCommitSha: mergeResult.sha,
                          repositoryId: repository.id,
                          sourceBranch: pullRequest.sourceBranch,
                          targetBranch: pullRequest.targetBranch,
                        },
                        organizationId:
                          repository.organizationId || repository.ownerId,
                        subject: pullRequestId,
                      })
                      .catch((err) =>
                        console.warn("[arbor] Event emit failed", err),
                      );

                    return {
                      success: true,
                      mergeCommitSha: mergeResult.sha,
                      error: null,
                    };
                  },
                );
              },
            [
              lambda,
              object,
              context,
              repositoryService,
              gitService,
              dbPool,
              pullRequestTable,
              eq,
              events,
              resolveStorageOwner,
              evaluatePullRequestMergeGate,
              administersRepository,
              toRepositoryOwnership,
            ],
          ),
        },
      },
    },
  };
});

export default GitMutationsPlugin;
