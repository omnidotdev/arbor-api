import { describe, expect, mock, spyOn, test } from "bun:test";

import { errors } from "jose";

import { AuthUnavailableError } from "lib/auth/authUnavailable";
import { readMemberToken, resolveProductMember } from "lib/auth/memberToken";

import type { ResolvedUser } from "lib/auth/resolveUserFromToken";

const HALCYON = { identityProviderId: "02ee38fc-a0c9-4804-b931-535e72bee6fb" };
const KEYSTONE = { identityProviderId: "17362f35-7ff9-44e3-9fd3-99ed4adf36d9" };

const member = { user: { id: "member-1" } } as unknown as ResolvedUser;

describe("resolveProductMember", () => {
  test("resolves a member whose token carries the product's audience", async () => {
    const verifyAudience = mock(async () => {});
    const resolveMember = mock(async () => member);

    expect(
      await resolveProductMember(HALCYON, "a.b.c", {
        verifyAudience,
        resolveMember,
      }),
    ).toBe(member);
    expect(verifyAudience).toHaveBeenCalledWith(
      "a.b.c",
      "https://api.halcyon.omni.dev",
    );
  });

  test("refuses a token issued to another audience without resolving it", async () => {
    const resolveMember = mock(async () => member);

    expect(
      await resolveProductMember(HALCYON, "a.b.c", {
        verifyAudience: async () => {
          throw new errors.JWTClaimValidationFailed(
            'unexpected "aud" claim value',
            {},
          );
        },
        resolveMember,
      }),
    ).toBeNull();
    expect(resolveMember).not.toHaveBeenCalled();
  });

  test("refuses an opaque token for a product that pins an audience", async () => {
    const resolveMember = mock(async () => member);

    // the default verifier refuses a token that is not a JWT
    expect(
      await resolveProductMember(HALCYON, "opaque-token", { resolveMember }),
    ).toBeNull();
    expect(resolveMember).not.toHaveBeenCalled();
  });

  test("says so when the identity provider cannot be reached, rather than refuse", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    const resolveMember = mock(async () => member);
    for (const outage of [
      new errors.JWKSTimeout(),
      Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
    ])
      await expect(
        resolveProductMember(HALCYON, "a.b.c", {
          verifyAudience: async () => {
            throw outage;
          },
          resolveMember,
        }),
      ).rejects.toBeInstanceOf(AuthUnavailableError);
    error.mockRestore();
    expect(resolveMember).not.toHaveBeenCalled();
  });

  test("keeps the userinfo check alone for a product without an audience", async () => {
    const verifyAudience = mock(async () => {
      throw new Error("must not be called");
    });

    expect(
      await resolveProductMember(KEYSTONE, "opaque-token", {
        verifyAudience,
        resolveMember: async () => member,
      }),
    ).toBe(member);
    expect(verifyAudience).not.toHaveBeenCalled();
  });
});

describe("readMemberToken", () => {
  test("reads the header without a Bearer prefix", () => {
    const request = new Request("https://arbor.test", {
      headers: { "X-Arbor-Member-Token": "Bearer  tok " },
    });
    expect(readMemberToken(request)).toBe("tok");
  });

  test("answers null when absent or empty", () => {
    expect(readMemberToken(undefined)).toBeNull();
    expect(readMemberToken(new Request("https://arbor.test"))).toBeNull();
    expect(
      readMemberToken(
        new Request("https://arbor.test", {
          headers: { "X-Arbor-Member-Token": "Bearer " },
        }),
      ),
    ).toBeNull();
  });
});
