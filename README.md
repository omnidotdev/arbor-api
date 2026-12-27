# Arbor API

Backend GraphQL API for Arbor, Omni's git hosting and collaboration service.

[Docs](https://docs.omni.dev/armory/arbor) | [Feedback](https://backfeed.omni.dev/workspaces/omni/projects/arbor) | [Discord](https://discord.gg/omnidotdev)

## Prerequisites

- [Bun](https://bun.sh)
- A reachable PostgreSQL instance (see `DATABASE_URL` in `.env.local`)

## Setup

```sh
# install dependencies
bun install

# create your local env file and fill in the values
cp .env.local.template .env.local

# generate local TLS certificates (dev server runs over HTTPS)
bun tls:generate

# apply database migrations
bun db:migrate
```

## Run

```sh
# development (hot reload, GraphiQL enabled, HTTPS on PORT, default 4000)
bun dev

# production (runs migrations, then the built server)
bun start
```

The GraphQL endpoint and GraphiQL playground are served at `/graphql`. In development the server listens over HTTPS (e.g. `https://localhost:4000`).

A personal access token works on GraphQL with the same limits as over git and MCP. A read-only token cannot run mutations. A token confined to named repositories reaches only those: its list queries return only rows from its repositories, moving a ref or merging needs that ref in the token's ref patterns, and repository-wide changes (settings, collaborators, branch protection, the merge queue) need the whole repository. Anything that would reach another repository or the wider workspace (people's other work, projects, topics, relationship edges, tokens) is refused with `FORBIDDEN`, and a confined token cannot create tokens.

## MCP server

Arbor exposes its own forge operations to agents over [MCP](https://modelcontextprotocol.io) at `/mcp`, so an agent drives repositories, pull requests, stacks and verification checks through a first-party surface rather than by scraping.

Authenticate with a personal access token as a bearer token:

```sh
Authorization: Bearer <personal access token>
```

Every tool is scoped twice: by the presented credential (a token may be read-only, and may be confined to named repositories) and by what the authenticating user may see. A repository the caller may not read is reported identically to one that does not exist.

### Agent instructions

A repository may define conventions for agents in a root `AGENTS.md`. `get_agent_instructions` returns it for a given repository and ref (defaulting to the default branch), and the server's handshake instructions tell connecting agents to consult it before proposing a change.

Arbor recognizes `AGENTS.md` only, not vendor-specific filenames, and reads it from the repository root. A repository that defines none gets `present: false`, which is a normal answer rather than an error.

### Working without a clone

`commit_files` writes one commit of whole-file changes (at most 100 files, 16 MiB each and 24 MiB in all) to a branch. Pass `expectedHeadSha` to add a commit on top of an existing branch, refused if the branch moved since, or `baseSha` to create the branch from that commit, refused if it exists, so every update is a fast-forward. Nothing is written when the branch refuses the commit. The token must hold the branch and every path, and the repository's storage limits apply as they do to a push; a commit emits `arbor.repository.pushed`. Each process runs one commit per repository at a time and at most eight in all, refusing the rest with "Committing is busy, try again", and `/mcp` authenticates a request before reading its body and refuses bodies over 40 MiB (room for 24 MiB of content sent as base64). It is authored as the token's user, with an `Arbor-Agent` trailer for an agent token. `close_pull_request` closes a pull request, `get_change` returns a change with its verification checks and their verdict, and `create_change` takes a `pullRequestId`: an open pull request in the stack's repository, from the change's `headBranch` into the stack's base branch. A check reported with the `commitSha` it ran against records it, and reporting a check, over MCP or GraphQL, emits `arbor.verification_check.reported` with that commit.

## Workspace repositories for Omni products

An Omni product keeps what it produces for a workspace in a repository the workspace owns. Its service user (see `src/lib/auth/serviceUsers.ts`, `actsForMembers`) calls `createWorkspaceRepository` with a member's own access token in the `X-Arbor-Member-Token` header. The member must belong to the workspace; the repository is created as if the member created it (owned by the workspace's organization, cloned at `<member>/<slug>`), and the product is added as a `write` collaborator on that repository only. Workspace members reach it through normal organization access, and an admin can revoke the product by removing the collaborator. The call is idempotent per workspace and slug.

The same product can move such a repository to another of the member's workspaces with `transferWorkspaceRepository` (same header), when the member is an owner or admin of both and the product holds write on the repository. The repository keeps its id, history, collaborators and the product's grant; its organization becomes the target and its owner the transferring member, so its clone path becomes `<member>/<slug>`. New repositories keep their storage under their id (`repository.storage_key` set, `_id/<id>.git`), and it stays where it is; storage still at the legacy `<owner>/<slug>.git` path (`storage_key` null) moves with it (arbor-git `RenameRepository` with `new_owner`). `src/scripts/migrateStorageToIds.ts` moves the older ones to their id, once; its header says how to run it. The old `<owner>/<slug>` path is kept in `repository_redirect`, so clone, fetch and push through it keep working; a repository that actually lives at a path always wins over a redirect. Idempotent, with a `dryRun` that only checks. The target workspace's limits apply as they would to a new repository: its private-repository limit, and its plan's storage limit (`max_storage_bytes`, counting the moved repository's bytes on top of what the target already stores). A move that would exceed either is refused.

A workspace repository belongs to the workspace, whoever created it. Its recorded owner keeps owner powers (and owner access) only while still a member of the workspace, and the workspace's owners and admins administer every repository in it: settings, visibility, collaborators, branch protection, and delete. A plain member reads it, and collaborators keep their own grant. Owners of personal repositories are unaffected. Visibility is not part of `updateRepository`'s patch: members change it with `setRepositoryVisibility(input: { rowId, visibility })` (the repository's administrators or an admin collaborator, the same people `updateRepository` takes), whose only write is the visibility change, so a failed request never leaves a repository half-changed. Making a workspace repository private, through it or any other path, must fit the workspace plan's private-repository limit (`max_private_repos`). Every way a workspace gains a private repository (creating one, making one private, moving a private one in) counts the workspace's private repositories and writes under one lock keyed on the workspace, in the same transaction, so concurrent requests on any mix of those paths cannot together exceed the limit. The database-backed race tests for this run when `PRIVATE_LIMIT_TEST_DATABASE_URL` points at a throwaway database (its tables are truncated).

Workspace membership reaches Arbor in a mirror (`organization_member`), which every workspace read uses: token claims, GraphQL visibility, row-level security, and entitlements. Only identity-provider claims grant a membership: a session, or a member token presented by a product on the workspace-repository paths. Each signed-in request syncs the member's workspaces from their session (at most every 5 minutes) and drops the ones they have left. Each request made with a personal access token checks the memberships its owner already has against the workspace directory Gatekeeper keeps in Warden (`/check/batch` with `AUTHZ_SERVICE_KEY`, one exact owner, admin and member check per workspace, at most every 5 minutes per user). The check runs in the background, so a token's request never waits on Warden, and behind a circuit breaker, so an outage fails fast instead of timing out on every request. The directory never adds a membership or raises a role, because it can lag a removal (a Warden delete that exhausted its retries leaves the old entry): it drops a workspace the owner has left, lowers a role that was lowered, and keeps a membership fresh only within 7 days of its last session confirmation (`session_confirmed_at`). So a token keeps its owner's workspaces for up to 14 days after they last signed in, loses one at its next use after they leave it, and a stale directory entry cannot keep a removed member's access alive past that. A Warden outage changes nothing (the mirror keeps serving within its window); without Warden configured, a token's workspace access lasts 7 days past its owner's last sign-in. When Vortex is configured to deliver Gatekeeper's events to `POST /webhooks/idp` (signed with `IDP_WEBHOOK_SECRET`), `member.removed` drops that one membership at once (ordered by the event's own time against the membership's last session confirmation, so a removal replayed or delivered after the member rejoined leaves the newer membership alone, while a directory refresh after the removal does not) and `organization.deleted` drops every membership of the deleted workspace. An hourly sweep deletes a membership nothing has confirmed for 7 days (no session, and no directory refresh, which may re-confirm one only within 7 days of its last session), so a membership is gone within 14 days of its last session confirmation (7 days without Warden). So a member who leaves, a repository's recorded owner included, stops seeing the workspace's private repositories at their next sign-in or token use (or at once, where the events are delivered), and in any case within 14 days of their last sign-in.

Gatekeeper delivers `organization.deleted` once the organization is gone from it, so Arbor deletes the workspace and everything in it, whoever made it: repositories (with their pull requests, stacks, collaborators, product grants and redirects), projects, agents, topics, memberships and the tokens bound to it. Git storage and search entries (repositories and their pull requests) go after the commit, retried until they do. The organization's id is recorded in `purged_organization`, so a session from before the deletion cannot bring the workspace back ("This workspace no longer exists"). A sweep every 10 minutes deletes a workspace whose deletion failed. Alert on two log lines: `storage_task_stuck`, for storage or search entries that keep failing to go, and `workspace_purge_stuck`, for a workspace still there an hour after its deletion. After restoring Gatekeeper from a backup older than a deletion, Arbor keeps refusing the restored workspace until its row in `purged_organization` is removed by hand.

`user.deleted` deletes what was the person's alone: repositories, projects, agents and topics outside any workspace or in a workspace already deleted, plus their tokens, memberships, collaborator grants and tester applications. Their repositories, projects, agents and topics in a live workspace (personal or team) stay until that workspace is deleted, as do the pull requests, comments, reviews and stacks they wrote in other people's repositories. While anything stays, the user row stays too, anonymized in place: no name, avatar or bio, an email on the reserved `users.invalid` domain, and a fresh identity no sign-in resolves to. Its access tokens are refused, and its username becomes a random `deleted-<hex>`, which frees the old one. The old clone URLs of the repositories it leaves keep working as redirects, and whoever takes the username next cannot create a repository at one of them. When the old username is an email address, no redirect keeps it. A repository whose storage is still at its `{username}/{slug}` path needs the username, so it stays until that storage has moved to the repository's id. A sweep every 10 minutes does that, removes anonymized rows nothing references any more, and finishes the cleanup of deleted workspaces that failed. So a personal workspace's content goes whichever event arrives first. An account with nothing left to keep is deleted outright, as before. Accounts are deleted only through the identity service: the API offers no account deletion of its own. A sign-in never changes an existing username. A new account with no handle gets a neutral `user-<id prefix>` username, never its email, and a new account whose handle another row still holds gets a suffix from its own id, which later sign-ins keep. The database-backed tests for this run when `IDP_DELETION_TEST_DATABASE_URL` points at a throwaway database (rows are added, nothing is truncated).

Updating a workspace's organization through GraphQL (`updateOrganization`) takes an admin of the workspace. The API offers no deletion: a workspace goes when Gatekeeper deletes it (above). The deletion marker (`deletedAt`, `deletionReason`) is not part of the patch: it marks workspaces deleted before `organization.deleted` removed them outright. Arbor asks Warden (`/check` with `AUTHZ_SERVICE_KEY`, about the caller's Gatekeeper id on `organization:<workspace id>`), so a role change counts without a new sign-in (answers are cached for up to 5 minutes), and a Warden outage refuses. A deleted organization cannot be changed. Without Warden configured (local development only; a deployed API refuses to start without it), the caller's session claims decide. The GraphQL tests for this run when `ORGANIZATION_AUTHZ_TEST_DATABASE_URL` points at a throwaway database (rows are added, nothing is truncated).

The same product can set such a repository's visibility with `setWorkspaceRepositoryVisibility` (same header), for a member who is an owner or admin of the workspace, when the product holds write on the repository:

```graphql
mutation {
  setWorkspaceRepositoryVisibility(
    input: { idpOrganizationId: "<workspace id>", slug: "site-demo", visibility: private }
  ) {
    rowId
    slug
    visibility
    error
  }
}
```

It is idempotent (an unchanged visibility succeeds without a write). Refusals come back in `error`: `Unauthorized` (not a product acting for members, an unresolvable member token, or a member outside the workspace), `A member token is required`, `Only workspace owners and admins can change a repository's visibility`, `Repository not found` (no such repository in the workspace, or one the product does not manage), and `Maximum number of private repositories reached for your plan`.

Members can move a repository themselves with `transferRepository` (from the repository's settings in Arbor): an owner or admin of the workspace it is in (or the owner of a personal repository) who is also an owner or admin of the target. The move is the same as a product's. Every move keeps the old path in `repository_redirect`, so old links into the previous workspace redirect too: `movedRepository(ownerSlug, repoSlug)` answers where a repository that moved away from a path lives now, only to callers who may read it, and the app redirects old `/@<workspace>/<repo>` links there.

Service-user PATs are minted once with `bun db:mint-service-pat <username>`, at the permission the definition declares (`patPermission`). Fractal has one read-only principal, the token minter (`fractal-token-minter`), whose PAT stays in Fractal's control plane and is the only credential that mints build read tokens (below). The minter has no Gatekeeper account, so its PAT is the only way to act as it. Like every service user that reaches git while Arbor is pre-launch, its local user id (printed by the mint script) must be on `ARBOR_BETA_WHITELIST_USER_IDS`, since minted tokens act as it.

### Build read tokens

A build platform reads a workspace's repository with a short-lived token minted for that repository and workspace, not with its own credential. Only a service user whose definition sets `mintsRepositoryReadTokens` (today `fractal-token-minter`, never a credential a tenant can read) can mint, with its own unconfined token. The route is served only on the internal listener (`INTERNAL_PORT`, default 4091), which a cluster-only Service exposes inside the cluster and nothing routes from outside; the public listener (`PORT`) answers 404 for every `/internal` path, and health stays on the public listener. The token is still checked on the internal listener, since the network boundary is defense in depth:

```sh
curl -X POST http://<internal service>:4091/internal/repositories/<owner>/<repo>/read-tokens \
  -H "Authorization: Bearer <fractal-token-minter PAT>" \
  -H "Content-Type: application/json" \
  -d '{ "organizationId": "<workspace id>", "ttlSeconds": 3600 }'
# 200 { "token": "arbor_pat_...", "expiresAt": "2026-12-15T05:00:00.000Z" }
```

`<owner>/<repo>` is the clone path (a trailing `.git` is ignored, and a moved repository's old path works), and `organizationId` is the workspace's identity-provider id, which must be the repository's workspace. `ttlSeconds` is clamped to 300 to 21600. Errors are `{ error, code }`: 401 `UNAUTHENTICATED` (not a minting service token), 400 `BAD_USER_INPUT` (missing workspace id, non-numeric lifetime, or no JSON body), 404 `NOT_FOUND` (no such repository, or a personal repository, or one in another or a deleted workspace: deliberately one answer, so a refusal never reveals which repositories exist or where; the precise cause is logged server-side as `read_token_refused`), and 503 `UNAVAILABLE` (retry). Public repositories are minted for under the same rules.

The token is read-only and confined to that one repository, which it reads (private or not) over git smart HTTP as the Basic-auth password with any username, and as a bearer token on the repository's REST reads. It never pushes, never runs a mutation, and cannot mint another token. Its workspace is checked on every use, so moving the repository to another workspace revokes it at once. Expired minted tokens are deleted every 15 minutes. The database-backed tests for this run when `READ_TOKEN_TEST_DATABASE_URL` points at a throwaway database (its tables are truncated).

### Making Keystone site repositories private

Site repositories Keystone created before builds minted read tokens are public. `bun db:backfill-site-visibility` makes every workspace repository whose slug starts with `site-` and on which the `keystone` service user is a collaborator private (personal repositories are never touched). It is a dry run by default and prints only counts (found, already private, to change, workspaces affected); add `--apply` to write:

```sh
bun db:backfill-site-visibility           # dry run
bun db:backfill-site-visibility --apply   # write
```

The workspace plan's private-repository limit is not applied to this migration. Fractal builds clone with read tokens minted for each repository and workspace, so a build keeps working when its repository turns private.

### Product repository grants

A first-party product that works in repositories a workspace already has (today Halcyon) is granted them one at a time by a workspace administrator, rather than holding write as a collaborator. Its service user definition sets `memberTokenAudience` (the product's API, the audience a relayed member token must carry) and `productGrantRefPatterns` (the only branches it may write, `refs/heads/halcyon/**` for Halcyon). With its own token and a member's token in `X-Arbor-Member-Token`, the product lists the repositories the member administers (`productEligibleRepositories`), and grants one (`grantRepositoryToProduct`, idempotent). The product or a repository administrator revokes a grant (`revokeProductRepositoryGrant`), and administrators see a repository's grants (`repositoryProductGrants`). Only a repository administrator, signed in to Arbor (the Connected products section of the repository's settings, or `setProductGrantLanding` with their own session), turns landing on or off; never a product, and never through a token. Moving a repository to another workspace revokes its grants and their job tokens. Grants emit `arbor.product_grant.created` and `arbor.product_grant.revoked` (with `reason: "repository-moved"` for a move).

An active grant makes the repository readable to the product. The product's own token is read-only, and it writes only with a one-hour job token from `mintProductRepositoryToken(repositoryId, permission)`, confined to that repository and the grant's branches. A job token never writes CI, ownership or build configuration: root dot-files and dot-directories, `CODEOWNERS`, and `fractal.yaml`. Token path patterns take `!` exclusions for this, `["**", "!.*"]` allowing everything but root dot-files. A job token cannot mint another, revoking the grant deletes the repository's live job tokens, and expired ones are deleted every 15 minutes. GraphQL write checks never count a grant, and a product is refused GraphQL writes to checks, reviews and changes even as a collaborator, so a product writes only over git and MCP, within its branches. Over MCP it keeps only `commit_files`, `create_pull_request` (from its own branches), `close_pull_request` and `comment_on_pull_request` (on its own pull requests), `create_stack`, `create_change` (on its own stacks) and `merge_change`; every other write tool is off for it.

A product lands its own change only through the MCP `merge_change` tool, and only when all of these hold: landing is on for its grant, the change's head is one of the job token's branches and still points at the change's commit, at least one required check of that commit ran and every required check of it passed (a check that names another commit, or none, does not count), and the base branch's protection rules allow it, counting only approvals given on that commit and never the product's own. Every review records the pull request's head when it was given (or when its state was last set); the server sets it, never the client. The landing is decided again just before the base branch moves. `merge_change` (and the `mergeChange` mutation) also takes an optional `expectedCommitSha`, the commit the caller checked: the change's recorded commit is compared with it under a row lock in the same transaction that lands it, and a change that has moved is refused with reason `head-moved`, landing nothing. It never reports checks itself. The database-backed tests for grants, job tokens and landing run when `PRODUCT_GRANT_TEST_DATABASE_URL` points at a throwaway database (its tables are truncated).

## Dev commands

| Command | Description |
| --- | --- |
| `bun build` | Build the server to `build/` |
| `bun test` | Run the test suite |
| `bun typecheck` | Type check with `tsc --noEmit` |
| `bun check` | Lint and format check (Biome) |
| `bun db:generate` | Generate migrations from schema changes |
| `bun db:migrate` | Apply pending migrations, then regenerate the GraphQL schema |
| `bun graphql:generate` | Regenerate `schema.graphql` from the database |
| `bun db:backfill-site-visibility` | Make Keystone site repositories private (dry run unless `--apply`) |

## Diagnostics

- Health check: `GET /health` returns `{ "status": "ok", "commit": "<sha>" }`
- Logs: the server logs to stdout/stderr; in development they stream to the `bun dev` terminal
- Common issues:
  - Server fails to start over HTTPS: run `bun tls:generate` to create `cert.pem` and `key.pem`
  - Database connection errors: verify `DATABASE_URL` and that Postgres is reachable, then run `bun db:migrate`
  - Stale GraphQL schema after a schema change: run `bun graphql:generate`

## License

The code in this repository is licensed under Apache 2.0, &copy; [Omni LLC](https://omni.dev). See [LICENSE.md](LICENSE.md) for more information.
