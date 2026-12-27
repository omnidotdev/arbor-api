import { EXPORTABLE } from "graphile-export";
import { context, lambda, object } from "postgraphile/grafast";
import { extendSchema } from "postgraphile/utils";

import { readMemberToken } from "lib/auth/memberToken";
import {
  grantRepositoryToProduct,
  mintProductRepositoryToken,
  productEligibleRepositories,
  repositoryProductGrants,
  revokeProductRepositoryGrant,
  setProductGrantLanding,
} from "lib/productGrant";

import type { FieldArgs } from "postgraphile/grafast";

/**
 * Product repository grants over GraphQL.
 *
 * A first-party product, with its own service credential and a member's
 * token in `X-Arbor-Member-Token`, lists the repositories the member could
 * grant it and grants one. The product or a repository administrator revokes
 * a grant. An administrator sees which products hold the repository and,
 * signed in, turns a product's landing on or off. Authorization lives in
 * `lib/productGrant/productGrant.service.ts`
 */
const ProductGrantPlugin = extendSchema(() => ({
  typeDefs: /* GraphQL */ `
    """
    A first-party product's access to a repository, granted by an administrator.
    """
    type ProductRepositoryGrant {
      rowId: UUID!
      repositoryId: UUID!
      """
      The product's name.
      """
      productName: String!
      """
      The product's service account handle.
      """
      productUsername: String!
      """
      Branches the product may push, as full-form ref globs.
      """
      refPatterns: [String!]!
      """
      Whether the product may merge its changes once every required check passes.
      """
      landWhenChecksPass: Boolean!
      grantedByUsername: String
      createdAt: Datetime!
      updatedAt: Datetime!
      revokedAt: Datetime
    }

    """
    Result of a product grant change.
    """
    type ProductRepositoryGrantPayload {
      grant: ProductRepositoryGrant
      error: String
    }

    """
    A repository a member administers, offered to a product.
    """
    type ProductEligibleRepository {
      rowId: UUID!
      name: String!
      slug: String!
      ownerUsername: String
      visibility: String!
      defaultBranch: String!
      """
      Whether the product already holds an active grant on it.
      """
      granted: Boolean!
      landWhenChecksPass: Boolean!
    }

    """
    Repositories a member could grant to the calling product.
    """
    type ProductEligibleRepositoriesPayload {
      repositories: [ProductEligibleRepository!]!
      error: String
    }

    input GrantRepositoryToProductInput {
      repositoryId: UUID!
    }

    input SetProductGrantLandingInput {
      repositoryId: UUID!
      grantId: UUID!
      enabled: Boolean!
    }

    input RevokeProductRepositoryGrantInput {
      repositoryId: UUID!
      """
      The grant to revoke. Required for a repository administrator; a product
      revokes its own grant on the repository.
      """
      grantId: UUID
    }

    extend type Query {
      """
      Repositories in a workspace that the member (token in the
      X-Arbor-Member-Token header) administers, for the calling first-party
      product to offer.
      """
      productEligibleRepositories(
        idpOrganizationId: String!
      ): ProductEligibleRepositoriesPayload

      """
      The products holding an active grant on a repository. Only for its
      administrators; empty for anyone else.
      """
      repositoryProductGrants(repositoryId: UUID!): [ProductRepositoryGrant!]!
    }

    extend type Mutation {
      """
      Grant the calling first-party product a repository, for a member (token
      in the X-Arbor-Member-Token header) who administers it. Idempotent.
      """
      grantRepositoryToProduct(
        input: GrantRepositoryToProductInput!
      ): ProductRepositoryGrantPayload

      """
      Let a connected product merge its own changes once every required check
      passes, or stop it. Only a repository administrator, signed in.
      """
      setProductGrantLanding(
        input: SetProductGrantLandingInput!
      ): ProductRepositoryGrantPayload

      """
      Revoke a product's access to a repository: the product's own, or any
      product's for a repository administrator.
      """
      revokeProductRepositoryGrant(
        input: RevokeProductRepositoryGrantInput!
      ): ProductRepositoryGrantPayload

      """
      Mint a one-hour token for a repository the calling product holds an
      active grant on, confined to that repository and the grant's branches.
      The token is returned once.
      """
      mintProductRepositoryToken(
        input: MintProductRepositoryTokenInput!
      ): MintProductRepositoryTokenPayload
    }

    input MintProductRepositoryTokenInput {
      repositoryId: UUID!
      """
      read or write.
      """
      permission: String!
    }

    """
    A minted product job token.
    """
    type MintProductRepositoryTokenPayload {
      """
      The token, shown once.
      """
      token: String
      expiresAt: Datetime
      permission: String
      """
      Branches the token may push, as full-form ref globs.
      """
      refPatterns: [String!]
      error: String
    }
  `,
  objects: {
    Query: {
      plans: {
        productEligibleRepositories: EXPORTABLE(
          (
            lambda,
            object,
            context,
            productEligibleRepositories,
            readMemberToken,
          ) =>
            (_$root: any, fieldArgs: FieldArgs) =>
              lambda(
                object({
                  idpOrganizationId: fieldArgs.getRaw("idpOrganizationId"),
                  db: context().get("db"),
                  observer: context().get("observer"),
                  scope: context().get("tokenScope"),
                  request: context().get("request"),
                }),
                async (args: any) =>
                  productEligibleRepositories({
                    observer: args.observer,
                    scope: args.scope,
                    memberToken: readMemberToken(args.request),
                    idpOrganizationId: String(args.idpOrganizationId ?? ""),
                    db: args.db,
                  }),
              ),
          [
            lambda,
            object,
            context,
            productEligibleRepositories,
            readMemberToken,
          ],
        ),
        repositoryProductGrants: EXPORTABLE(
          (lambda, object, context, repositoryProductGrants) =>
            (_$root: any, fieldArgs: FieldArgs) =>
              lambda(
                object({
                  repositoryId: fieldArgs.getRaw("repositoryId"),
                  db: context().get("db"),
                  observer: context().get("observer"),
                  organizations: context().get("organizations"),
                }),
                async (args: any) =>
                  repositoryProductGrants({
                    observer: args.observer,
                    organizations: args.organizations,
                    repositoryId: args.repositoryId,
                    db: args.db,
                  }),
              ),
          [lambda, object, context, repositoryProductGrants],
        ),
      },
    },
    Mutation: {
      plans: {
        grantRepositoryToProduct: EXPORTABLE(
          (
            lambda,
            object,
            context,
            grantRepositoryToProduct,
            readMemberToken,
          ) =>
            (_$root: any, fieldArgs: FieldArgs) =>
              lambda(
                object({
                  input: fieldArgs.getRaw("input"),
                  db: context().get("db"),
                  observer: context().get("observer"),
                  scope: context().get("tokenScope"),
                  request: context().get("request"),
                }),
                async (args: any) =>
                  grantRepositoryToProduct({
                    observer: args.observer,
                    scope: args.scope,
                    memberToken: readMemberToken(args.request),
                    repositoryId: args.input.repositoryId,
                    db: args.db,
                  }),
              ),
          [lambda, object, context, grantRepositoryToProduct, readMemberToken],
        ),
        setProductGrantLanding: EXPORTABLE(
          (lambda, object, context, setProductGrantLanding) =>
            (_$root: any, fieldArgs: FieldArgs) =>
              lambda(
                object({
                  input: fieldArgs.getRaw("input"),
                  db: context().get("db"),
                  observer: context().get("observer"),
                  scope: context().get("tokenScope"),
                  claimsSource: context().get("claimsSource"),
                  organizations: context().get("organizations"),
                }),
                async (args: any) =>
                  setProductGrantLanding({
                    observer: args.observer,
                    scope: args.scope,
                    claimsSource: args.claimsSource,
                    organizations: args.organizations,
                    repositoryId: args.input.repositoryId,
                    grantId: args.input.grantId,
                    enabled: args.input.enabled,
                    db: args.db,
                  }),
              ),
          [lambda, object, context, setProductGrantLanding],
        ),
        revokeProductRepositoryGrant: EXPORTABLE(
          (lambda, object, context, revokeProductRepositoryGrant) =>
            (_$root: any, fieldArgs: FieldArgs) =>
              lambda(
                object({
                  input: fieldArgs.getRaw("input"),
                  db: context().get("db"),
                  observer: context().get("observer"),
                  scope: context().get("tokenScope"),
                  organizations: context().get("organizations"),
                }),
                async (args: any) =>
                  revokeProductRepositoryGrant({
                    observer: args.observer,
                    scope: args.scope,
                    organizations: args.organizations,
                    repositoryId: args.input.repositoryId,
                    grantId: args.input.grantId ?? null,
                    db: args.db,
                  }),
              ),
          [lambda, object, context, revokeProductRepositoryGrant],
        ),
        mintProductRepositoryToken: EXPORTABLE(
          (lambda, object, context, mintProductRepositoryToken) =>
            (_$root: any, fieldArgs: FieldArgs) =>
              lambda(
                object({
                  input: fieldArgs.getRaw("input"),
                  db: context().get("db"),
                  observer: context().get("observer"),
                  scope: context().get("tokenScope"),
                }),
                async (args: any) =>
                  mintProductRepositoryToken({
                    observer: args.observer,
                    scope: args.scope,
                    repositoryId: args.input.repositoryId,
                    permission: args.input.permission,
                    db: args.db,
                  }),
              ),
          [lambda, object, context, mintProductRepositoryToken],
        ),
      },
    },
  },
}));

export default ProductGrantPlugin;
