import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildSchema, parse, validate } from "graphql";

import {
  ROOT_POLICIES,
  confinementRefusal,
  tokenRepositoryFilter,
} from "./tokenConfinement";

import type { TokenScope } from "lib/auth/tokenScope";
import type { ConfinementLookup, RowKind } from "./tokenConfinement";

/**
 * GraphQL confinement for repository-scoped tokens. Regression: the GraphQL
 * surface only checked a token's read/write permission, so a token confined to
 * one repository could read and write every repository its owner reaches, and
 * mint an unconfined token. Runs against the committed schema, so the field
 * shapes are the real ones
 */
const schema = buildSchema(
  readFileSync(
    join(import.meta.dir, "../../../../generated/graphql/schema.graphql"),
    "utf8",
  ),
);

/** Confined to all of repo-a */
const repoScope: TokenScope = {
  permission: "write",
  repositories: [
    { repositoryId: "repo-a", refPatterns: null, pathPatterns: null },
  ],
};

/** Confined to agent branches in repo-a */
const agentScope: TokenScope = {
  permission: "write",
  repositories: [
    {
      repositoryId: "repo-a",
      refPatterns: ["refs/heads/agent/*"],
      pathPatterns: null,
    },
  ],
};

/** Confined to nothing */
const emptyScope: TokenScope = { permission: "write", repositories: [] };

const unconfined: TokenScope = { permission: "write", repositories: null };

const rows: Record<string, { kind: RowKind; repositoryId: string }> = {
  "pr-a": { kind: "pullRequest", repositoryId: "repo-a" },
  "pr-a-agent": { kind: "pullRequest", repositoryId: "repo-a" },
  "pr-b": { kind: "pullRequest", repositoryId: "repo-b" },
  "stack-a": { kind: "stack", repositoryId: "repo-a" },
  "stack-a-agent": { kind: "stack", repositoryId: "repo-a" },
  "stack-b": { kind: "stack", repositoryId: "repo-b" },
  "change-a": { kind: "change", repositoryId: "repo-a" },
  "change-a-agent": { kind: "change", repositoryId: "repo-a" },
  "change-b": { kind: "change", repositoryId: "repo-b" },
  "comment-a": { kind: "pullRequestComment", repositoryId: "repo-a" },
  "comment-b": { kind: "pullRequestComment", repositoryId: "repo-b" },
  "rule-a": { kind: "branchProtectionRule", repositoryId: "repo-a" },
};

const pullRequestTargets: Record<string, string> = {
  "pr-a": "refs/heads/master",
  "pr-a-agent": "refs/heads/agent/base",
  "pr-b": "refs/heads/master",
};

const stackBases: Record<string, string> = {
  "stack-a": "refs/heads/master",
  "stack-a-agent": "refs/heads/agent/base",
  "stack-b": "refs/heads/master",
};

const changeStacks: Record<string, string> = {
  "change-a": "stack-a",
  "change-a-agent": "stack-a-agent",
  "change-b": "stack-b",
};

const repositoryOf = async (kind: RowKind, id: string) => {
  if (kind === "repository") return id;
  const row = rows[id];
  return row?.kind === kind ? row.repositoryId : null;
};

const lookup: ConfinementLookup = {
  repositoryOf,
  pullRequestTarget: async (id) => {
    const repositoryId = await repositoryOf("pullRequest", id);
    const ref = pullRequestTargets[id];
    return repositoryId && ref ? { repositoryId, ref } : null;
  },
  stackBase: async (id) => {
    const repositoryId = await repositoryOf("stack", id);
    const ref = stackBases[id];
    return repositoryId && ref ? { repositoryId, ref } : null;
  },
  changeBase: async (id) => {
    const stackId = changeStacks[id];
    const repositoryId = await repositoryOf("change", id);
    const ref = stackId ? stackBases[stackId] : undefined;
    return repositoryId && ref ? { repositoryId, ref } : null;
  },
};

const failingLookup: ConfinementLookup = {
  repositoryOf: async () => {
    throw new Error("connection refused");
  },
  pullRequestTarget: async () => {
    throw new Error("connection refused");
  },
  stackBase: async () => {
    throw new Error("connection refused");
  },
  changeBase: async () => {
    throw new Error("connection refused");
  },
};

/** The refusal for an operation, after checking the test document is valid */
const refusal = (
  scope: TokenScope,
  source: string,
  variableValues: Record<string, unknown> = {},
  withLookup: ConfinementLookup = lookup,
) => {
  const document = parse(source);
  expect(validate(schema, document)).toEqual([]);

  return confinementRefusal({
    scope,
    schema,
    document,
    variableValues,
    lookup: withLookup,
  });
};

const allowed = async (
  scope: TokenScope,
  source: string,
  variables?: Record<string, unknown>,
) => expect(await refusal(scope, source, variables)).toBeNull();

const refused = async (
  scope: TokenScope,
  source: string,
  variables?: Record<string, unknown>,
) => expect(await refusal(scope, source, variables)).toBeString();

describe("unconfined credentials", () => {
  test("are never refused here", async () => {
    await allowed(
      unconfined,
      `mutation { createPersonalAccessToken(name: "ci") { token } }`,
    );
    await allowed(unconfined, `query { organizations { nodes { rowId } } }`);
  });
});

describe("token minting", () => {
  test("a confined token cannot mint a token", async () => {
    await refused(
      repoScope,
      `mutation { createPersonalAccessToken(name: "escape") { token } }`,
    );
  });

  test("nor delete its owner's tokens", async () => {
    await refused(
      repoScope,
      `mutation { deletePersonalAccessToken(input: { rowId: "pat-1" }) { clientMutationId } }`,
    );
  });
});

describe("reads", () => {
  test("repository-derived connections, filtered to the token's repositories", async () => {
    await allowed(
      repoScope,
      `query {
        repositories { nodes { rowId name owner { name } organization { slug }
          pullRequests { nodes { title author { name } } }
          stacks { nodes { changes { nodes { title verificationChecks { nodes { status } } } } } }
        } }
        pullRequests { nodes { title } }
        pullRequestComments { nodes { body } }
        observer { rowId }
      }`,
    );
  });

  test("a singular read in the token's repository", async () => {
    await allowed(repoScope, `query { pullRequest(rowId: "pr-a") { title } }`);
    await allowed(
      repoScope,
      `query Q($id: UUID!) { stack(rowId: $id) { title } }`,
      { id: "stack-a" },
    );
  });

  test("a singular read in another repository, or of a missing row", async () => {
    await refused(repoScope, `query { pullRequest(rowId: "pr-b") { title } }`);
    await refused(
      repoScope,
      `query Q($id: UUID!) { change(rowId: $id) { title } }`,
      { id: "change-b" },
    );
    await refused(
      repoScope,
      `query { pullRequestComment(rowId: "missing") { body } }`,
    );
  });

  test("an alias cannot hide an out-of-scope read beside an allowed one", async () => {
    await refused(
      repoScope,
      `query {
        a: pullRequest(rowId: "pr-a") { title }
        b: pullRequest(rowId: "pr-b") { title }
      }`,
    );
  });

  test("workspace-wide and global-id reads are refused", async () => {
    for (const source of [
      `query { organizations { nodes { rowId } } }`,
      `query { projects { nodes { rowId } } }`,
      `query { topics { nodes { rowId } } }`,
      `query { agents { nodes { rowId } } }`,
      `query { personalAccessTokens { nodes { rowId } } }`,
      `query { repositoryRelationships { nodes { rowId } } }`,
      `query { node(id: "WyJQdWxsUmVxdWVzdCIsInByLWIiXQ==") { id } }`,
      `query { pullRequestById(id: "WyJQdWxsUmVxdWVzdCIsInByLWIiXQ==") { title } }`,
    ])
      await refused(repoScope, source);
  });

  test("a person or workspace reached from the repository exposes only its own fields", async () => {
    await refused(
      repoScope,
      `query { repositories { nodes { owner { authoredPullRequests { nodes { title } } } } } }`,
    );
    await refused(
      repoScope,
      `query { repositories { nodes { organization { repositories { nodes { name } } } } } }`,
    );
    await refused(
      repoScope,
      `query { pullRequest(rowId: "pr-a") { authoredByAgent { pullRequestsByAuthoredByAgentId { nodes { title } } } } }`,
    );
  });

  test("edges out of the repository are refused", async () => {
    await refused(
      repoScope,
      `query { repositories { nodes {
        repositoryRelationshipsBySourceRepositoryId { nodes { targetRepository { name } } }
      } } }`,
    );
    await refused(
      repoScope,
      `query { repositories { nodes { projectRepositories { nodes { rowId } } } } }`,
    );
    await refused(
      repoScope,
      `query { pullRequest(rowId: "pr-a") { topicPullRequests { nodes { rowId } } } }`,
    );
  });

  test("fragments are followed", async () => {
    await refused(
      repoScope,
      `query { ...Leak } fragment Leak on Query { organizations { nodes { rowId } } }`,
    );
    await refused(
      repoScope,
      `query { pullRequest(rowId: "pr-a") { ... on PullRequest { author { ...Author } } } }
       fragment Author on User { authoredPullRequests { nodes { title } } }`,
    );
  });

  test("introspection and typenames carry no repository data", async () => {
    await allowed(
      repoScope,
      `query { __typename __schema { queryType { name } } }`,
    );
  });

  test("a token confined to nothing reads nothing by id", async () => {
    await allowed(emptyScope, `query { repositories { nodes { rowId } } }`);
    await refused(emptyScope, `query { pullRequest(rowId: "pr-a") { title } }`);
  });
});

describe("writes", () => {
  test("generated writes in the token's repository", async () => {
    await allowed(
      repoScope,
      `mutation {
        createStack(input: { stack: { repositoryId: "repo-a", authorId: "u", title: "t" } }) { clientMutationId }
        updateStack(input: { rowId: "stack-a", patch: { title: "t" } }) { clientMutationId }
        createChange(input: { change: { stackId: "stack-a", repositoryId: "repo-a", title: "t" } }) { clientMutationId }
        createPullRequestComment(input: { pullRequestComment: { pullRequestId: "pr-a", authorId: "u", body: "b", replyToId: "comment-a" } }) { clientMutationId }
        deletePullRequest(input: { rowId: "pr-a" }) { clientMutationId }
      }`,
    );
  });

  test("generated writes that name another repository's rows", async () => {
    for (const source of [
      `mutation { createStack(input: { stack: { repositoryId: "repo-b", authorId: "u", title: "t" } }) { clientMutationId } }`,
      `mutation { updateStack(input: { rowId: "stack-b", patch: { title: "t" } }) { clientMutationId } }`,
      `mutation { createChange(input: { change: { stackId: "stack-b", repositoryId: "repo-a", title: "t" } }) { clientMutationId } }`,
      `mutation { createPullRequestComment(input: { pullRequestComment: { pullRequestId: "pr-a", authorId: "u", body: "b", replyToId: "comment-b" } }) { clientMutationId } }`,
      `mutation { deletePullRequest(input: { rowId: "pr-b" }) { clientMutationId } }`,
      `mutation { updatePullRequestComment(input: { rowId: "missing", patch: { body: "b" } }) { clientMutationId } }`,
    ])
      await refused(repoScope, source);
  });

  test("the payload's query field is checked like the root", async () => {
    await refused(
      repoScope,
      `mutation { updateStack(input: { rowId: "stack-a", patch: { title: "t" } }) {
        query { organizations { nodes { rowId } } }
      } }`,
    );
  });

  test("refs are checked against the token's ref patterns", async () => {
    await allowed(
      agentScope,
      `mutation { createRef(input: { repositoryId: "repo-a", name: "refs/heads/agent/x", oid: "abc" }) { error } }`,
    );
    await refused(
      agentScope,
      `mutation { createRef(input: { repositoryId: "repo-a", name: "refs/heads/master", oid: "abc" }) { error } }`,
    );
    await refused(
      agentScope,
      `mutation { deleteRef(input: { repositoryId: "repo-a", name: "refs/heads/master" }) { error } }`,
    );
  });

  test("merging lands on the target branch, so it needs that ref", async () => {
    await refused(
      agentScope,
      `mutation { mergePullRequest(input: { pullRequestId: "pr-a" }) { success } }`,
    );
    await allowed(
      agentScope,
      `mutation { mergePullRequest(input: { pullRequestId: "pr-a-agent" }) { success } }`,
    );
    await refused(
      agentScope,
      `mutation { mergeChange(input: { changeId: "change-a" }) { success } }`,
    );
    await allowed(
      agentScope,
      `mutation { mergeChange(input: { changeId: "change-a-agent" }) { success } }`,
    );
    await refused(
      agentScope,
      `mutation { enqueueStack(input: { stackId: "stack-a" }) { success } }`,
    );
    await allowed(
      repoScope,
      `mutation { mergePullRequest(input: { pullRequestId: "pr-a" }) { success } }`,
    );
    await refused(
      repoScope,
      `mutation { mergePullRequest(input: { pullRequestId: "pr-b" }) { success } }`,
    );
  });

  test("repository-wide operations need the whole repository", async () => {
    for (const source of [
      `mutation { processMergeQueue(input: { repositoryId: "repo-a" }) { success } }`,
      `mutation { updateRepository(input: { rowId: "repo-a", patch: { description: "d" } }) { clientMutationId } }`,
      `mutation { renameRepository(input: { rowId: "repo-a", newSlug: "renamed" }) { error } }`,
      `mutation { deleteBranchProtectionRule(input: { rowId: "rule-a" }) { clientMutationId } }`,
      `mutation { createRepositoryCollaborator(input: { repositoryCollaborator: { repositoryId: "repo-a", userId: "u" } }) { clientMutationId } }`,
    ]) {
      await allowed(repoScope, source);
      await refused(agentScope, source);
    }
  });

  test("opening, closing, and reopening pull requests stay in the repository", async () => {
    await allowed(
      agentScope,
      `mutation { openPullRequest(input: { repositoryId: "repo-a", title: "t", sourceBranch: "agent/x", targetBranch: "master" }) { rowId } }`,
    );
    await refused(
      repoScope,
      `mutation { openPullRequest(input: { repositoryId: "repo-b", title: "t", sourceBranch: "x", targetBranch: "master" }) { rowId } }`,
    );
    await allowed(
      repoScope,
      `mutation { closePullRequest(input: { pullRequestId: "pr-a" }) { error } }`,
    );
    await refused(
      repoScope,
      `mutation { reopenPullRequest(input: { pullRequestId: "pr-b" }) { error } }`,
    );
  });

  test("creating, transferring, or reaching beyond repositories is refused", async () => {
    for (const source of [
      `mutation { createRepositoryWithGit(input: { name: "n", slug: "s" }) { error } }`,
      `mutation { transferRepository(input: { repositoryId: "repo-a", newOwnerId: "u" }) { error } }`,
      `mutation { updateUser(input: { rowId: "u", patch: { name: "n" } }) { clientMutationId } }`,
      `mutation { createProject(input: { project: { name: "p", slug: "p", ownerId: "u" } }) { clientMutationId } }`,
    ]) {
      const document = parse(source);
      // these inputs drift often, so only the refusal matters, not validity
      expect(
        await confinementRefusal({
          scope: repoScope,
          schema,
          document,
          variableValues: {},
          lookup,
        }),
      ).toBeString();
    }
  });

  test("a lookup that fails refuses rather than allows", async () => {
    expect(
      await refusal(
        repoScope,
        `mutation { updateStack(input: { rowId: "stack-a", patch: { title: "t" } }) { clientMutationId } }`,
        {},
        failingLookup,
      ),
    ).toBeString();
  });
});

describe("subscriptions", () => {
  test("comment changes only on the token's pull requests", async () => {
    await allowed(
      repoScope,
      `subscription { pullRequestCommentChanged(pullRequestId: "pr-a") { action } }`,
    );
    await refused(
      repoScope,
      `subscription { pullRequestCommentChanged(pullRequestId: "pr-b") { action } }`,
    );
  });
});

describe("ROOT_POLICIES", () => {
  test("every policy names a real root field", () => {
    const roots = {
      Query: schema.getQueryType(),
      Mutation: schema.getMutationType(),
      Subscription: schema.getSubscriptionType(),
    };

    for (const coordinate of Object.keys(ROOT_POLICIES)) {
      const [typeName, fieldName] = coordinate.split(".") as [
        keyof typeof roots,
        string,
      ];
      expect(roots[typeName]?.getFields()[fieldName]).toBeDefined();
    }
  });
});

describe("tokenRepositoryFilter", () => {
  test("null for an unconfined credential or none at all", () => {
    expect(tokenRepositoryFilter(unconfined)).toBeNull();
    expect(tokenRepositoryFilter(undefined)).toBeNull();
  });

  test("a Postgres array of the token's repositories", () => {
    expect(tokenRepositoryFilter(repoScope)).toBe("{repo-a}");
  });

  test("an empty array, matching nothing, for a token confined to nothing", () => {
    expect(tokenRepositoryFilter(emptyScope)).toBe("{}");
  });
});
