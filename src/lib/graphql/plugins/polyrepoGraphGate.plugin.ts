import {
  GraphQLError,
  Kind,
  getNamedType,
  getNullableType,
  getOperationAST,
  isListType,
  isObjectType,
} from "graphql";

import { GRAPH_LEVEL, requireUserGraphLevel } from "lib/entitlements";

import type { Plugin } from "@envelop/core";
import type {
  DocumentNode,
  FragmentDefinitionNode,
  GraphQLField,
  GraphQLObjectType,
  GraphQLOutputType,
  GraphQLSchema,
  SelectionSetNode,
} from "graphql";
import type { GraphQLContext } from "lib/graphql/createGraphqlContext";

/**
 * Server-side gate for the org-wide polyrepo graph (a Pro capability).
 *
 * The polyrepo graph is composed from generic reads: a list of repositories
 * with their cross-repository relationship edges. The `polyrepoGraphAccess`
 * field only gates a client that chooses to request it, so this hook enforces
 * the same tier on the reads themselves: an operation that selects cross-repo
 * relationship edges across a LIST of repositories (any repository connection
 * or list, however it is reached), or the relationship edges directly from
 * the root, requires the viewer's Pro graph capability.
 *
 * Edges read through a single repository (the per-project graph, which walks
 * `projectRepositories.repository`) stay on the free tier, as do every other
 * repository read.
 */

/** The cross-repository edge type the polyrepo graph is built from */
const EDGE_TYPE_NAME = "RepositoryRelationship";

/** The repository type */
const REPOSITORY_TYPE_NAME = "Repository";

/** Introspection and typename fields carry no data */
const isMetaField = (name: string) => name.startsWith("__");

/**
 * Whether a field type is a collection of the named type: a list of it, or a
 * connection whose `nodes` lists it
 */
const isCollectionOf = (type: GraphQLOutputType, typeName: string): boolean => {
  const nullable = getNullableType(type);
  if (isListType(nullable)) return getNamedType(nullable).name === typeName;

  const named = getNamedType(type);
  if (!isObjectType(named)) return false;

  const nodes = named.getFields().nodes;
  return (
    nodes !== undefined &&
    isListType(getNullableType(nodes.type)) &&
    getNamedType(nodes.type).name === typeName
  );
};

/** Whether a field reads relationship edges (one, a list, or a connection) */
const readsEdges = (type: GraphQLOutputType): boolean =>
  getNamedType(type).name === EDGE_TYPE_NAME ||
  isCollectionOf(type, EDGE_TYPE_NAME);

/**
 * Whether an operation reads cross-repo edges in polyrepo shape: edges under a
 * repository collection, or edges straight from the root. Fragments are
 * followed (with a cycle guard); an unresolvable operation reads nothing here
 * (validation rejects it before execution).
 * @knipignore Exported for unit tests
 */
export const readsPolyrepoGraph = (
  schema: GraphQLSchema,
  document: DocumentNode,
  operationName?: string | null,
): boolean => {
  const operation = getOperationAST(document, operationName ?? undefined);
  if (!operation) return false;

  const rootType =
    operation.operation === "query"
      ? schema.getQueryType()
      : operation.operation === "mutation"
        ? schema.getMutationType()
        : schema.getSubscriptionType();
  if (!rootType) return false;

  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION)
      fragments.set(definition.name.value, definition);
  }

  const walk = (
    selectionSet: SelectionSetNode,
    parentType: GraphQLObjectType,
    underRepositoryCollection: boolean,
    atRoot: boolean,
    seenFragments: ReadonlySet<string>,
  ): boolean =>
    selectionSet.selections.some((selection) => {
      if (selection.kind === Kind.FIELD) {
        const name = selection.name.value;
        if (isMetaField(name)) return false;

        const field: GraphQLField<unknown, unknown> | undefined =
          parentType.getFields()[name];
        if (!field) return false;

        if (readsEdges(field.type) && (atRoot || underRepositoryCollection))
          return true;

        const named = getNamedType(field.type);
        if (!selection.selectionSet || !isObjectType(named)) return false;

        return walk(
          selection.selectionSet,
          named,
          underRepositoryCollection ||
            isCollectionOf(field.type, REPOSITORY_TYPE_NAME),
          false,
          seenFragments,
        );
      }

      // Inline fragments and spreads narrow the parent type, never the context
      const fragment =
        selection.kind === Kind.INLINE_FRAGMENT
          ? selection
          : fragments.get(selection.name.value);
      if (!fragment) return false;

      const spreadName =
        selection.kind === Kind.FRAGMENT_SPREAD ? selection.name.value : null;
      if (spreadName && seenFragments.has(spreadName)) return false;

      // An interface or union condition keeps walking against the parent
      const conditionName = fragment.typeCondition?.name.value;
      const conditionType = conditionName
        ? schema.getType(conditionName)
        : parentType;

      return walk(
        fragment.selectionSet,
        isObjectType(conditionType) ? conditionType : parentType,
        underRepositoryCollection,
        atRoot,
        spreadName ? new Set([...seenFragments, spreadName]) : seenFragments,
      );
    });

  return walk(operation.selectionSet, rootType, false, true, new Set());
};

/** The upgrade prompt a below-tier polyrepo read gets (survives masking) */
const polyrepoTierRequiredError = (): GraphQLError =>
  new GraphQLError("This feature is available on the Pro plan", {
    extensions: { code: "GRAPH_TIER_REQUIRED", requiredLevel: GRAPH_LEVEL.ORG },
  });

/**
 * Envelop plugin enforcing the polyrepo graph tier on every operation.
 *
 * Inserted after the authentication plugin so `observer` and `db` are on the
 * context. The static document check runs first, so an operation that does not
 * read the polyrepo graph never pays for the plan lookup.
 */
export const polyrepoGraphGatePlugin: Plugin<GraphQLContext> = {
  async onExecute({ args }) {
    if (!readsPolyrepoGraph(args.schema, args.document, args.operationName))
      return;

    const { observer, db } = args.contextValue;
    if (!observer) throw polyrepoTierRequiredError();

    await requireUserGraphLevel(observer.id, db, GRAPH_LEVEL.ORG);
  },

  async onSubscribe({ args }) {
    if (!readsPolyrepoGraph(args.schema, args.document, args.operationName))
      return;

    const { observer, db } = args.contextValue;
    if (!observer) throw polyrepoTierRequiredError();

    await requireUserGraphLevel(observer.id, db, GRAPH_LEVEL.ORG);
  },
};

export default polyrepoGraphGatePlugin;
