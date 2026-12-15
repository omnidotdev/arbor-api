import { eq } from "drizzle-orm";
import {
  Kind,
  getArgumentValues,
  getNamedType,
  getOperationAST,
  getVariableValues,
  isInterfaceType,
  isLeafType,
  isObjectType,
} from "graphql";

import {
  scopeAllowsRef,
  scopeAllowsRepository,
  scopeCoversRepository,
} from "lib/auth/tokenScope";
import {
  branchProtectionRuleTable,
  changeTable,
  externalDependencyTable,
  mergeBatchTable,
  mergeQueueEntryTable,
  pullRequestTable,
  stackTable,
} from "lib/db/schema";

import type {
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  GraphQLField,
  GraphQLInterfaceType,
  GraphQLObjectType,
  GraphQLSchema,
  SelectionSetNode,
} from "graphql";
import type { TokenScope } from "lib/auth/tokenScope";
import type { dbPool } from "lib/db/db";

/**
 * GraphQL confinement for repository-scoped tokens.
 *
 * A personal access token can be confined to named repositories (and refs and
 * paths within them). The git transport and the MCP tools enforce that
 * confinement; this is the same boundary for GraphQL. It only acts on a
 * confined token: an IDP session or an unconfined token passes untouched.
 *
 * It FAILS CLOSED. Every root field a confined token selects must have a policy
 * in `ROOT_POLICIES`, and the policy must resolve every repository (and ref) the
 * field reaches to one inside the token's scope. A root field without a policy,
 * a row that does not exist, or a lookup that fails refuses the operation.
 * Reads that return lists are not resolved here: their connections are filtered
 * in SQL to the token's repositories (`RepositoryRead.plugin.ts`), which is what
 * `filtered` marks.
 *
 * Below the root, a selection may not leave the repository: a person,
 * workspace, or agent reached from a row exposes only its own scalar fields,
 * and the types that span repositories (projects, topics, relationship edges,
 * tokens, workspace membership) are refused wherever they are reached.
 */

/** A row kind a policy can resolve to its repository */
export type RowKind =
  | "repository"
  | "pullRequest"
  | "pullRequestComment"
  | "pullRequestReview"
  | "stack"
  | "change"
  | "verificationCheck"
  | "externalDependency"
  | "mergeBatch"
  | "mergeQueueEntry"
  | "branchProtectionRule";

/** A repository and the ref an operation moves in it */
interface RefTarget {
  repositoryId: string;
  ref: string;
}

/** Row lookups the policies need. Each resolves null for a missing row */
export interface ConfinementLookup {
  /** The repository a row belongs to */
  repositoryOf(kind: RowKind, id: string): Promise<string | null>;
  /** The branch a pull request merges into */
  pullRequestTarget(pullRequestId: string): Promise<RefTarget | null>;
  /** The branch a stack lands on */
  stackBase(stackId: string): Promise<RefTarget | null>;
  /** The branch a change's stack lands on */
  changeBase(changeId: string): Promise<RefTarget | null>;
}

/** What a root field reaches */
interface Target {
  repositoryId: string;
  /** A ref the operation moves, checked against the token's ref patterns */
  ref?: string;
  /** The operation acts on the whole repository, so needs all of it */
  wholeRepository?: boolean;
}

type Args = Record<string, unknown>;

/** Resolve a root field's targets, or null to refuse */
type Resolver = (
  args: Args,
  lookup: ConfinementLookup,
) => Promise<Target[] | null>;

/** A connection filtered in SQL to the token's repositories, or no repository data */
const FILTERED = "filtered";

type Policy = typeof FILTERED | Resolver;

interface TargetOptions {
  wholeRepository?: boolean;
}

/** The string at a path in the field's arguments, if there is one */
const stringAt = (args: Args, path: string[]): string | null => {
  let value: unknown = args;
  for (const key of path) {
    if (value === null || typeof value !== "object") return null;
    value = (value as Args)[key];
  }
  return typeof value === "string" && value.length > 0 ? value : null;
};

/** A repository id given directly */
const repositoryArg =
  (path: string[], options: TargetOptions = {}): Resolver =>
  async (args) => {
    const repositoryId = stringAt(args, path);
    return repositoryId ? [{ repositoryId, ...options }] : null;
  };

/** A row id, resolved to the row's repository */
const rowArg =
  (kind: RowKind, path: string[], options: TargetOptions = {}): Resolver =>
  async (args, lookup) => {
    const id = stringAt(args, path);
    const repositoryId = id ? await lookup.repositoryOf(kind, id) : null;
    return repositoryId ? [{ repositoryId, ...options }] : null;
  };

/** A ref named directly in a repository */
const refArg =
  (repositoryPath: string[], refPath: string[]): Resolver =>
  async (args) => {
    const repositoryId = stringAt(args, repositoryPath);
    const ref = stringAt(args, refPath);
    return repositoryId && ref ? [{ repositoryId, ref }] : null;
  };

/** A ref an operation moves, resolved from a row */
const landsOn =
  (
    path: string[],
    resolve: (
      lookup: ConfinementLookup,
      id: string,
    ) => Promise<RefTarget | null>,
  ): Resolver =>
  async (args, lookup) => {
    const id = stringAt(args, path);
    const target = id ? await resolve(lookup, id) : null;
    return target ? [target] : null;
  };

/**
 * The references a create input carries to rows that live in a repository. A
 * created row must sit entirely inside the token's scope, so each one counts
 */
const FOREIGN_KEYS: Record<string, RowKind> = {
  repositoryId: "repository",
  stackId: "stack",
  changeId: "change",
  parentChangeId: "change",
  pullRequestId: "pullRequest",
  replyToId: "pullRequestComment",
};

/** A generated create: every repository its input references */
const createInput =
  (inputKey: string, options: TargetOptions = {}): Resolver =>
  async (args, lookup) => {
    const input = (args.input as Args | undefined)?.[inputKey];
    if (!input || typeof input !== "object") return null;

    const targets: Target[] = [];
    for (const [key, kind] of Object.entries(FOREIGN_KEYS)) {
      const id = stringAt(input as Args, [key]);
      if (!id) continue;

      const repositoryId = await lookup.repositoryOf(kind, id);
      if (!repositoryId) return null;
      targets.push({ repositoryId, ...options });
    }

    return targets.length ? targets : null;
  };

/** A generated update and delete, by the row's primary key */
const rowMutations = (
  typeName: string,
  kind: RowKind,
  options: TargetOptions = {},
): Record<string, Resolver> => ({
  [`Mutation.update${typeName}`]: rowArg(kind, ["input", "rowId"], options),
  [`Mutation.delete${typeName}`]: rowArg(kind, ["input", "rowId"], options),
});

const WHOLE: TargetOptions = { wholeRepository: true };

/**
 * Every root field a confined token may select, keyed by schema coordinate.
 * Anything absent is refused
 */
export const ROOT_POLICIES: Record<string, Policy> = {
  // connections, filtered in SQL to the token's repositories
  "Query.repositories": FILTERED,
  "Query.pullRequests": FILTERED,
  "Query.stacks": FILTERED,
  "Query.changes": FILTERED,
  "Query.pullRequestComments": FILTERED,
  "Query.pullRequestReviews": FILTERED,
  "Query.verificationChecks": FILTERED,
  "Query.externalDependencies": FILTERED,
  "Query.mergeBatches": FILTERED,
  "Query.mergeQueueEntries": FILTERED,
  "Query.repositoryCollaborators": FILTERED,
  // the caller's own identity, and the root re-entered from a payload (its
  // fields are checked against these same policies)
  "Query.observer": FILTERED,
  "Query.query": FILTERED,

  // single rows, by primary key
  "Query.pullRequest": rowArg("pullRequest", ["rowId"]),
  "Query.pullRequestComment": rowArg("pullRequestComment", ["rowId"]),
  "Query.pullRequestReview": rowArg("pullRequestReview", ["rowId"]),
  "Query.stack": rowArg("stack", ["rowId"]),
  "Query.change": rowArg("change", ["rowId"]),
  "Query.verificationCheck": rowArg("verificationCheck", ["rowId"]),
  "Query.externalDependency": rowArg("externalDependency", ["rowId"]),
  "Query.mergeBatch": rowArg("mergeBatch", ["rowId"]),
  "Query.mergeQueueEntry": rowArg("mergeQueueEntry", ["rowId"]),
  "Query.branchProtectionRule": rowArg("branchProtectionRule", ["rowId"]),
  "Query.repositoryCollaborator": repositoryArg(["repositoryId"]),
  "Query.stackMergeability": rowArg("change", ["changeId"]),

  // refs, checked against the token's ref patterns (the push boundary's rule)
  "Mutation.createRef": refArg(["input", "repositoryId"], ["input", "name"]),
  "Mutation.deleteRef": refArg(["input", "repositoryId"], ["input", "name"]),

  // landing work advances the target branch in-process, so the token needs
  // that ref (the `merge_change` MCP tool's rule)
  "Mutation.mergePullRequest": landsOn(
    ["input", "pullRequestId"],
    (lookup, id) => lookup.pullRequestTarget(id),
  ),
  "Mutation.mergeChange": landsOn(["input", "changeId"], (lookup, id) =>
    lookup.changeBase(id),
  ),
  "Mutation.enqueueStack": landsOn(["input", "stackId"], (lookup, id) =>
    lookup.stackBase(id),
  ),

  // pull requests
  "Mutation.openPullRequest": repositoryArg(["input", "repositoryId"]),
  "Mutation.closePullRequest": rowArg("pullRequest", [
    "input",
    "pullRequestId",
  ]),
  "Mutation.reopenPullRequest": rowArg("pullRequest", [
    "input",
    "pullRequestId",
  ]),
  ...rowMutations("PullRequest", "pullRequest"),
  "Mutation.createPullRequestComment": createInput("pullRequestComment"),
  ...rowMutations("PullRequestComment", "pullRequestComment"),
  "Mutation.createPullRequestReview": createInput("pullRequestReview"),
  ...rowMutations("PullRequestReview", "pullRequestReview"),

  // stacks, changes, checks, dependencies
  "Mutation.createStack": createInput("stack"),
  ...rowMutations("Stack", "stack"),
  "Mutation.createChange": createInput("change"),
  ...rowMutations("Change", "change"),
  "Mutation.createVerificationCheck": createInput("verificationCheck"),
  ...rowMutations("VerificationCheck", "verificationCheck"),
  "Mutation.createExternalDependency": createInput("externalDependency"),
  ...rowMutations("ExternalDependency", "externalDependency"),

  // repository-wide: settings, access, and every branch at once, so a token
  // confined to some refs or paths of the repository may not
  "Mutation.processMergeQueue": repositoryArg(["input", "repositoryId"], WHOLE),
  "Mutation.initializeRepository": repositoryArg(
    ["input", "repositoryId"],
    WHOLE,
  ),
  "Mutation.renameRepository": repositoryArg(["input", "rowId"], WHOLE),
  "Mutation.updateRepository": repositoryArg(["input", "rowId"], WHOLE),
  "Mutation.setRepositoryVisibility": repositoryArg(["input", "rowId"], WHOLE),
  "Mutation.deleteRepository": repositoryArg(["input", "rowId"], WHOLE),
  "Mutation.createBranchProtectionRule": createInput(
    "branchProtectionRule",
    WHOLE,
  ),
  ...rowMutations("BranchProtectionRule", "branchProtectionRule", WHOLE),
  "Mutation.createRepositoryCollaborator": createInput(
    "repositoryCollaborator",
    WHOLE,
  ),
  "Mutation.updateRepositoryCollaborator": repositoryArg(
    ["input", "repositoryId"],
    WHOLE,
  ),
  "Mutation.deleteRepositoryCollaborator": repositoryArg(
    ["input", "repositoryId"],
    WHOLE,
  ),

  "Subscription.pullRequestCommentChanged": rowArg("pullRequest", [
    "pullRequestId",
  ]),
};

/**
 * Types reached below the root that expose only their own scalar fields: a
 * person, workspace, or agent is shown on a row (an author, an owner) but its
 * connections span every repository it touches
 */
const LEAF_ONLY_TYPES: ReadonlySet<string> = new Set([
  "User",
  "Organization",
  "Agent",
  "Observer",
]);

/**
 * Types that span repositories or describe the workspace rather than a
 * repository, refused wherever they are reached (their connections and edges
 * share the prefix)
 */
const OUT_OF_SCOPE_TYPE_PREFIXES: readonly string[] = [
  "PersonalAccessToken",
  "OrganizationMember",
  "Project",
  "Topic",
  "TesterApplication",
  "RepositoryRelationship",
];

/** Introspection and typename fields carry no repository data */
const isMetaField = (name: string) => name.startsWith("__");

type ParentType = GraphQLObjectType | GraphQLInterfaceType;

/** A root field selected by the operation, with its arguments */
interface RootSelection {
  coordinate: string;
  field: GraphQLField<unknown, unknown>;
  node: FieldNode;
}

/**
 * Walk the operation, refusing a nested field that leaves the repository and
 * collecting every root field (including the root re-entered from a payload)
 */
const collectSelections = (
  schema: GraphQLSchema,
  document: DocumentNode,
  rootType: GraphQLObjectType,
  selectionSet: SelectionSetNode,
): { refusal: string | null; roots: RootSelection[] } => {
  const rootTypes = new Set(
    [
      schema.getQueryType(),
      schema.getMutationType(),
      schema.getSubscriptionType(),
    ].filter(Boolean),
  );

  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION)
      fragments.set(definition.name.value, definition);
  }

  const roots: RootSelection[] = [];

  const walk = (
    set: SelectionSetNode,
    parentType: ParentType,
    seenFragments: ReadonlySet<string>,
  ): string | null => {
    for (const selection of set.selections) {
      if (selection.kind === Kind.FIELD) {
        const name = selection.name.value;
        if (isMetaField(name)) continue;

        const coordinate = `${parentType.name}.${name}`;
        const field = parentType.getFields()[name];
        if (!field) return coordinate;

        const named = getNamedType(field.type);

        if (rootTypes.has(parentType as GraphQLObjectType)) {
          roots.push({ coordinate, field, node: selection });
        } else if (LEAF_ONLY_TYPES.has(parentType.name) && !isLeafType(named)) {
          return coordinate;
        }

        if (
          OUT_OF_SCOPE_TYPE_PREFIXES.some((prefix) =>
            named.name.startsWith(prefix),
          )
        )
          return coordinate;

        if (
          selection.selectionSet &&
          (isObjectType(named) || isInterfaceType(named))
        ) {
          const refusal = walk(selection.selectionSet, named, seenFragments);
          if (refusal) return refusal;
        }

        continue;
      }

      const fragment =
        selection.kind === Kind.INLINE_FRAGMENT
          ? selection
          : fragments.get(selection.name.value);
      if (!fragment) return parentType.name;

      const spreadName =
        selection.kind === Kind.FRAGMENT_SPREAD ? selection.name.value : null;
      if (spreadName && seenFragments.has(spreadName)) continue;

      const conditionName = fragment.typeCondition?.name.value;
      const conditionType = conditionName
        ? schema.getType(conditionName)
        : parentType;

      const refusal = walk(
        fragment.selectionSet,
        conditionType &&
          (isObjectType(conditionType) || isInterfaceType(conditionType))
          ? conditionType
          : parentType,
        spreadName ? new Set([...seenFragments, spreadName]) : seenFragments,
      );
      if (refusal) return refusal;
    }

    return null;
  };

  return { refusal: walk(selectionSet, rootType, new Set()), roots };
};

/** Whether the scope reaches a target */
const allows = (scope: TokenScope, target: Target): boolean =>
  scopeAllowsRepository(scope, target.repositoryId) &&
  (target.ref === undefined ||
    scopeAllowsRef(scope, target.repositoryId, target.ref)) &&
  (!target.wholeRepository ||
    scopeCoversRepository(scope, target.repositoryId));

/**
 * Why a confined token may not run an operation, or null when it may.
 *
 * Null for an unconfined scope. The reason names the schema coordinate that was
 * refused, which is public schema information and never row data
 */
export const confinementRefusal = async ({
  scope,
  schema,
  document,
  operationName,
  variableValues,
  lookup,
}: {
  scope: TokenScope;
  schema: GraphQLSchema;
  document: DocumentNode;
  operationName?: string | null;
  variableValues?: Record<string, unknown> | null;
  lookup: ConfinementLookup;
}): Promise<string | null> => {
  if (scope.repositories === null) return null;

  const refuse = (coordinate: string) =>
    `This token is confined to its repositories and cannot use ${coordinate}`;

  const operation = getOperationAST(document, operationName ?? undefined);
  if (!operation) return refuse("this operation");

  const rootType =
    operation.operation === "query"
      ? schema.getQueryType()
      : operation.operation === "mutation"
        ? schema.getMutationType()
        : schema.getSubscriptionType();
  if (!rootType) return refuse(operation.operation);

  const { refusal, roots } = collectSelections(
    schema,
    document,
    rootType,
    operation.selectionSet,
  );
  if (refusal) return refuse(refusal);

  const variables = getVariableValues(
    schema,
    operation.variableDefinitions ?? [],
    variableValues ?? {},
  );
  if (variables.errors) return refuse(rootType.name);

  for (const { coordinate, field, node } of roots) {
    const policy = ROOT_POLICIES[coordinate];
    if (!policy) return refuse(coordinate);
    if (policy === FILTERED) continue;

    try {
      const args = getArgumentValues(field, node, variables.coerced);
      const targets = await policy(args, lookup);

      if (!targets?.every((target) => allows(scope, target)))
        return refuse(coordinate);
    } catch {
      // an argument that cannot be read or a lookup that fails is a refusal,
      // never a pass
      return refuse(coordinate);
    }
  }

  return null;
};

/**
 * The token's repositories as a Postgres array literal, for the SQL read
 * filters, or null when the credential is not confined. A token confined to no
 * repository gives `{}`, which matches nothing
 */
export const tokenRepositoryFilter = (
  scope: TokenScope | undefined | null,
): string | null => {
  if (!scope || scope.repositories === null) return null;
  return `{${scope.repositories.map((bound) => bound.repositoryId).join(",")}}`;
};

/** Tables whose rows carry their repository directly */
const REPOSITORY_TABLES = {
  pullRequest: pullRequestTable,
  stack: stackTable,
  change: changeTable,
  externalDependency: externalDependencyTable,
  mergeBatch: mergeBatchTable,
  mergeQueueEntry: mergeQueueEntryTable,
  branchProtectionRule: branchProtectionRuleTable,
} as const;

/** Build the lookup from the request's database handle */
export const createConfinementLookup = (
  db: typeof dbPool,
): ConfinementLookup => {
  const directRepository = async (
    kind: keyof typeof REPOSITORY_TABLES,
    id: string,
  ): Promise<string | null> => {
    const table = REPOSITORY_TABLES[kind];
    const [row] = await db
      .select({ repositoryId: table.repositoryId })
      .from(table)
      .where(eq(table.id, id))
      .limit(1);
    return row?.repositoryId ?? null;
  };

  return {
    repositoryOf: async (kind, id) => {
      switch (kind) {
        case "repository":
          return id;
        case "pullRequestComment": {
          const row = await db.query.pullRequestCommentTable.findFirst({
            where: (table, { eq }) => eq(table.id, id),
            columns: { pullRequestId: true },
          });
          return row
            ? directRepository("pullRequest", row.pullRequestId)
            : null;
        }
        case "pullRequestReview": {
          const row = await db.query.pullRequestReviewTable.findFirst({
            where: (table, { eq }) => eq(table.id, id),
            columns: { pullRequestId: true },
          });
          return row
            ? directRepository("pullRequest", row.pullRequestId)
            : null;
        }
        case "verificationCheck": {
          const row = await db.query.verificationCheckTable.findFirst({
            where: (table, { eq }) => eq(table.id, id),
            columns: { changeId: true },
          });
          return row ? directRepository("change", row.changeId) : null;
        }
        default:
          return directRepository(kind, id);
      }
    },
    pullRequestTarget: async (id) => {
      const row = await db.query.pullRequestTable.findFirst({
        where: (table, { eq }) => eq(table.id, id),
        columns: { repositoryId: true, targetBranch: true },
      });
      return row
        ? {
            repositoryId: row.repositoryId,
            ref: `refs/heads/${row.targetBranch}`,
          }
        : null;
    },
    stackBase: async (id) => {
      const row = await db.query.stackTable.findFirst({
        where: (table, { eq }) => eq(table.id, id),
        columns: { repositoryId: true, baseBranch: true },
      });
      return row
        ? {
            repositoryId: row.repositoryId,
            ref: `refs/heads/${row.baseBranch}`,
          }
        : null;
    },
    changeBase: async (id) => {
      const row = await db.query.changeTable.findFirst({
        where: (table, { eq }) => eq(table.id, id),
        columns: { repositoryId: true },
        with: { stack: { columns: { baseBranch: true } } },
      });
      return row?.stack
        ? {
            repositoryId: row.repositoryId,
            ref: `refs/heads/${row.stack.baseBranch}`,
          }
        : null;
    },
  };
};
