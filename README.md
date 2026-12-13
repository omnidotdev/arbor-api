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

## Workspace repositories for Omni products

An Omni product keeps what it produces for a workspace in a repository the workspace owns. Its service user (see `src/lib/auth/serviceUsers.ts`, `actsForMembers`) calls `createWorkspaceRepository` with a member's own access token in the `X-Arbor-Member-Token` header. The member must belong to the workspace; the repository is created as if the member created it (owned by the workspace's organization, cloned at `<member>/<slug>`), and the product is added as a `write` collaborator on that repository only. Workspace members reach it through normal organization access, and an admin can revoke the product by removing the collaborator. The call is idempotent per workspace and slug.

The same product can move such a repository to another of the member's workspaces with `transferWorkspaceRepository` (same header), when the member is an owner or admin of both and the product holds write on the repository. The repository keeps its id, history, collaborators and the product's grant; its organization becomes the target and its owner the transferring member, so its storage moves to `<member>/<slug>` (arbor-git `RenameRepository` with `new_owner`). The old `<owner>/<slug>` path is kept in `repository_redirect`, so clone, fetch and push through it keep working; a repository that actually lives at a path always wins over a redirect. Idempotent, with a `dryRun` that only checks. The target workspace's limits apply as they would to a new repository: its private-repository limit, and its plan's storage limit (`max_storage_bytes`, counting the moved repository's bytes on top of what the target already stores). A move that would exceed either is refused.

Members can move a repository themselves with `transferRepository` (from the repository's settings in Arbor): an owner or admin of the workspace it is in (or the owner of a personal repository) who is also an owner or admin of the target. The move is the same as a product's. Every move keeps the old path in `repository_redirect`, so old links into the previous workspace redirect too: `movedRepository(ownerSlug, repoSlug)` answers where a repository that moved away from a path lives now, only to callers who may read it, and the app redirects old `/@<workspace>/<repo>` links there.

Service-user PATs are minted once with `bun db:mint-service-pat <username>`, at the permission the definition declares (`patPermission`): the Fractal build reader (`fractal-builds`) is read-only and is what Fractal clones Arbor sources with.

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

## Diagnostics

- Health check: `GET /health` returns `{ "status": "ok", "commit": "<sha>" }`
- Logs: the server logs to stdout/stderr; in development they stream to the `bun dev` terminal
- Common issues:
  - Server fails to start over HTTPS: run `bun tls:generate` to create `cert.pem` and `key.pem`
  - Database connection errors: verify `DATABASE_URL` and that Postgres is reachable, then run `bun db:migrate`
  - Stale GraphQL schema after a schema change: run `bun graphql:generate`

## License

The code in this repository is licensed under Apache 2.0, &copy; [Omni LLC](https://omni.dev). See [LICENSE.md](LICENSE.md) for more information.
