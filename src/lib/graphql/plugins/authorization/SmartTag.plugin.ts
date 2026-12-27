import { deletedIdentitySmartTags } from "@omnidotdev/providers/deleted-identity";
import { jsonPgSmartTags } from "postgraphile/utils";

/**
 * Smart tag plugin, which controls Postgraphile API surface emission.
 * @see https://postgraphile.org/postgraphile/5/pg-smart-tags
 */
const SmartTagPlugin = jsonPgSmartTags({
  version: 1,
  config: {
    class: {
      repository: {
        tags: {
          // Hide the auto-generated createRepository. It inserts the row without
          // initializing git storage on disk, producing a repository that cannot
          // be cloned or pushed to. createRepositoryWithGit is the only correct
          // creation path (it also enforces the private-repo entitlement).
          // Update and delete stay: both are authorized and have side effects
          // wired up (rename moves storage, delete removes it).
          //
          // The two query behaviors remove Query.repository(rowId:) and
          // Query.repositoryById. Those return one row rather than a
          // connection, so RepositoryRead.plugin.ts cannot scope them, and they
          // were a complete bypass of it: a private repository was readable
          // directly by id, and GitTypes hangs ref/commit/tree access off
          // Repository. Removing the unprotected path is more reliable than
          // trying to filter a single-row plan. Every live consumer already
          // reads through the `repositories` connection, which IS scoped
          // (see repositoryBySlug / repositoryWithBranches in arbor-app).
          // `-query:resource:single` rather than a bare `-single`: the latter
          // also strips the singular RELATION fields (Stack.repository,
          // PullRequest.repository), which the app does use. `-node` removes
          // the by-node-id accessor, which is the same bypass reached through a
          // constructed Node ID
          behavior: "-insert -query:resource:single -node",
        },
        attribute: {
          // Changed only through setRepositoryVisibility, where making a
          // workspace repository private is the mutation's only write (it is
          // committed under the workspace's private-limit lock)
          visibility: {
            tags: {
              behavior: "+orderBy -update",
            },
          },
          // Ownership is fixed at creation. Patching either column moved a
          // repository into any organization (or to any user) with no check
          // that the destination consented, so neither is updatable. The
          // updateRepository wrapper refuses both as a backstop
          owner_id: {
            tags: {
              behavior: "-update",
            },
          },
          organization_id: {
            tags: {
              behavior: "-update",
            },
          },
          // Where the git storage lives. Written by the server only, and
          // nothing a caller needs to know
          storage_key: {
            tags: {
              behavior: "-*",
            },
          },
          // The slug is part of the clone path and may be part of the storage
          // path, so it changes only through renameRepository, which validates
          // it and moves the storage when it has to. The updateRepository
          // wrapper refuses it as a backstop
          slug: {
            tags: {
              behavior: "-update",
            },
          },
        },
      },
      product_repository_grant: {
        tags: {
          // Which first-party products hold a repository, and what they may
          // do there. Read and changed only through the product grant plugin,
          // which checks the caller administers the repository
          behavior: "-*",
        },
        constraint: {
          product_repository_grant_repository_id_repository_id_fk: {
            tags: { behavior: "-*" },
          },
          product_repository_grant_service_user_id_user_id_fk: {
            tags: { behavior: "-*" },
          },
          product_repository_grant_granted_by_id_user_id_fk: {
            tags: { behavior: "-*" },
          },
        },
      },
      repository_redirect: {
        tags: {
          // Old repository paths, written only by a repository transfer and
          // read only by the git transport to keep old clone URLs working.
          // Nothing about them belongs in the API: which paths a repository
          // used to live at is not for any caller to list or change
          behavior: "-*",
        },
        constraint: {
          repository_redirect_repository_id_repository_id_fk: {
            tags: { behavior: "-*" },
          },
          repository_redirect_organization_id_organization_id_fk: {
            tags: { behavior: "-*" },
          },
        },
      },
      // Deleted accounts are recorded only by the identity webhook, and read only
      // when a user would be created
      ...deletedIdentitySmartTags.class,
      repository_storage_task: {
        tags: {
          // Git storage the server still has to remove
          // (lib/repository/storagePurge), not for any caller to list or change
          behavior: "-*",
        },
      },
      // Records the next versions keep for the server alone. Named here first, so
      // that going back to this version keeps them out of the API as well
      deleted_organization: {
        tags: {
          behavior: "-*",
        },
      },
      purged_organization: {
        tags: {
          behavior: "-*",
        },
      },
      organization_member: {
        tags: {
          // The membership mirror is written only by the server, from a
          // session's identity-provider claims (lib/auth/organizationMembership)
          // and the workspace-repository path. The generated mutations let any
          // caller insert themselves into any organization with any role,
          // which an access token then honors as real membership: create,
          // read, and push in that organization's repositories. Reads stay
          // (RepositoryRead.plugin.ts scopes them)
          behavior: "-insert -update -delete",
        },
        attribute: {
          // Server bookkeeping for how long the workspace directory may
          // re-confirm the row, not part of the membership
          session_confirmed_at: {
            tags: { behavior: "-*" },
          },
        },
      },
      organization: {
        tags: {
          // A workspace is deleted only through the identity service
          // (`organization.deleted`, lib/idp/deletion.ts), which removes its
          // storage and search entries too. ServerOnlyMutations.plugin.ts
          // refuses it as well.
          // The node-id removals are restated because a class behavior tag
          // replaces the ones NoNodeIdMutations.plugin.ts adds
          behavior: "-delete -nodeId:resource:update -nodeId:resource:delete",
        },
        attribute: {
          // The identity-provider id is what membership and roles are matched
          // on, so repointing it would hand this organization's repositories to
          // the members of whichever organization it was pointed at
          idp_organization_id: {
            tags: {
              behavior: "-update",
            },
          },
          // Written by the server only
          created_at: {
            tags: {
              behavior: "-insert -update",
            },
          },
          updated_at: {
            tags: {
              behavior: "-insert -update",
            },
          },
          // Billing linkage is server-managed. A client value could attach
          // another workspace's subscription to this organization
          subscription_id: {
            tags: {
              behavior: "-insert -update",
            },
          },
          // Kept out of the API entirely. An organization row is readable by
          // anyone who can see one of its repositories (so a public repository
          // shows its workspace), and which billing account pays for it, or
          // whether and why it was deleted, is not for them. Only the server
          // reads these, through Drizzle
          billing_account_id: {
            tags: {
              behavior: "-*",
            },
          },
          deleted_at: {
            tags: {
              behavior: "-*",
            },
          },
          deletion_reason: {
            tags: {
              behavior: "-*",
            },
          },
          // Mirrored from the identity provider's claims; it decides which
          // plan a personal repository's paid graph features resolve against,
          // so it is server-managed and kept out of the API entirely
          is_personal: {
            tags: {
              behavior: "-*",
            },
          },
        },
      },
      // Server-written tables. The merge queue service creates and advances
      // batches and entries (enqueueStack and processMergeQueue gate on write
      // access); a client write could enqueue into, reorder, or evict from
      // another workspace's queue. Tester applications are created by
      // submitTesterApplication and decided by the decision consumer; an
      // approved row admits a user to the beta, so a client write would let
      // anyone approve themselves. Reads stay. ServerOnlyMutations.plugin.ts
      // refuses each mutation as well, in case a tag is dropped
      merge_batch: {
        tags: {
          behavior: "-insert -update -delete",
        },
      },
      merge_queue_entry: {
        tags: {
          behavior: "-insert -update -delete",
        },
      },
      tester_application: {
        tags: {
          behavior: "-insert -update -delete",
        },
      },
      pull_request: {
        tags: {
          // Pull requests are opened through openPullRequest, which assigns the
          // per-repository number and binds the author to the caller. The
          // generated insert let a caller pick both, and the initial state.
          // A class behavior tag replaces the node-id removals
          // NoNodeIdMutations.plugin.ts adds, so they are restated here;
          // without them the unwrapped updatePullRequestById and
          // deletePullRequestById reappear
          behavior: "-insert -nodeId:resource:update -nodeId:resource:delete",
        },
        attribute: {
          // Lifecycle columns move only through closePullRequest,
          // reopenPullRequest, and mergePullRequest; patching them would fake
          // a merge or a close
          number: {
            tags: {
              behavior: "-update",
            },
          },
          state: {
            tags: {
              behavior: "-update",
            },
          },
          merge_commit_sha: {
            tags: {
              behavior: "-update",
            },
          },
          merged_at: {
            tags: {
              behavior: "-update",
            },
          },
          closed_at: {
            tags: {
              behavior: "-update",
            },
          },
        },
      },
      pull_request_review: {
        attribute: {
          // The commit a review was given on is recorded by the server
          // (ReviewedCommit.plugin.ts); a client value would let an approval
          // claim code its reviewer never saw
          commit_sha: {
            tags: {
              behavior: "-insert -update",
            },
          },
        },
      },
      pull_request_comment: {
        attribute: {
          // A reply belongs to its thread. The column carries no foreign key, so
          // ImmutableReferences.plugin.ts does not cover it
          reply_to_id: {
            tags: {
              behavior: "-update",
            },
          },
        },
      },
      repository_collaborator: {
        attribute: {
          permission: {
            tags: {
              behavior: "+orderBy",
            },
          },
        },
      },
      user: {
        tags: {
          // Remove every root accessor for users. `users` listed every account
          // to any caller, and the single-row accessors were worse than the
          // listing they bypassed: `userByEmail` remained a working oracle even
          // after the email attribute was hidden below, so an anonymous caller
          // could confirm an address belonged to an account and read that
          // account's username and activity graph back. Single-row plans cannot
          // be filtered (see RepositoryRead.plugin.ts), so removal is the fix.
          //
          // Nothing consumes these: arbor-app queries no root user field, and
          // authentication resolves users through Drizzle in
          // lib/auth/resolveUserFromToken.ts, never through GraphQL. The
          // authenticated user reads themselves via `observer`.
          //
          // `-query:resource:single` rather than a bare `-single`, which would
          // also strip the singular RELATION fields (PullRequest.author,
          // Repository.owner, PullRequestReview.reviewer) the attribution UI
          // renders. Those stay, and are already scoped by the repository
          // predicate that gates reaching the parent row at all
          //
          // `-insert` because users are created by the OAuth flow only, in the
          // Drizzle upsert in lib/auth/resolveUserFromToken.ts. The generated
          // createUser was dead surface that User.plugin.ts rejected on every
          // call; its wrapper stays as defence in depth if this tag is ever
          // dropped, the way createRepository does
          //
          // `-delete` because accounts are deleted only through the identity
          // service (`user.deleted`, lib/idp/deletion.ts), which keeps what
          // workspaces and other people still have. A row delete would
          // cascade it away. ServerOnlyMutations.plugin.ts refuses it as well
          behavior:
            "-insert -delete -query:resource:single -query:resource:connection -query:resource:list -node",
        },
        attribute: {
          // Exposing these leaked the email address and IDP subject of every
          // account to any caller. Neither is needed: the authenticated user's
          // own email comes from the `observer` query, and nothing reads the
          // IDP id through the API. Kept alongside the root-accessor removal
          // above as defence in depth, since User is still reachable through
          // relations
          email: {
            tags: {
              behavior: "-*",
            },
          },
          identity_provider_id: {
            tags: {
              behavior: "-*",
            },
          },
          // The username is the owner segment of every storage path, set
          // only from identity provider claims at sign-in. The updateUser
          // wrapper refuses it as a backstop
          username: {
            tags: {
              behavior: "-update",
            },
          },
          // Written by the server only. Former repository paths are matched
          // against when an account was created (lib/repository/formerPath).
          // The updateUser wrapper refuses both as a backstop
          created_at: {
            tags: {
              behavior: "-update",
            },
          },
          updated_at: {
            tags: {
              behavior: "-update",
            },
          },
        },
      },
      personal_access_token: {
        tags: {
          // Tokens are minted only through the custom createPersonalAccessToken
          // mutation, and fetched only through the observer-scoped connection.
          // Hide the auto-generated insert/update mutations (which would accept
          // a raw tokenHash) and the single-row/node accessors (which would let
          // a caller read another user's token by id)
          behavior: "-insert -update -single -node",
        },
        attribute: {
          token_hash: {
            tags: {
              // Never expose the token hash anywhere in the API surface
              behavior: "-*",
            },
          },
          // Set only on a build read token minted through the internal route,
          // never by a client. Which workspace a service token reads for is
          // not API surface, and it must never be writable
          bound_organization_id: {
            tags: {
              behavior: "-*",
            },
          },
        },
        constraint: {
          // Hide the Organization -> bound tokens reverse relation for the same
          // reason: a workspace's members must not enumerate service tokens
          personal_access_token_bound_organization_id_organization_id_fk: {
            tags: {
              behavior: "-*",
            },
          },
          // Hide the User -> personalAccessTokens reverse relation. Users read
          // their own tokens only through the observer-scoped root connection;
          // without this a caller could read another user's token metadata via
          // the user/users queries
          personal_access_token_user_id_user_id_fk: {
            tags: {
              behavior: "-connection -list -single",
            },
          },
        },
      },
      personal_access_token_repository: {
        tags: {
          // A token's repository whitelist is what confines it, so it is set
          // once at mint time by createPersonalAccessToken and is immutable
          // afterwards. Without this, deletePersonalAccessTokenRepository would
          // let a caller widen a confined token back to full reach, which is
          // exactly the boundary the whitelist exists to enforce
          behavior: "-insert -update -delete -single -node",
        },
        constraint: {
          // Hide the Repository -> tokens reverse relation: which tokens are
          // scoped to a repository is not something a repository viewer should
          // be able to enumerate. `-single` is deliberately NOT set, so the
          // forward whitelistRow -> repository field stays readable and a token
          // owner can see what their own token is confined to
          personal_access_token_repository_repository_id_repository_id_fk: {
            tags: {
              behavior: "-connection -list",
            },
          },
        },
      },
    },
  },
});

export default SmartTagPlugin;
