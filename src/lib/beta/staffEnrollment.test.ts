import { describe, expect, mock, test } from "bun:test";

import { createStaffGate } from "@omnidotdev/providers";

import {
  ensureStaffEnrollment,
  isLegacyDomainStaff,
  isOmniStaff,
} from "./staffEnrollment";

const observer = {
  id: "u1",
  identityProviderId: "gk-u1",
  username: "staffer",
  email: "staffer@omni.dev",
};

/**
 * A fake Warden staff list: admits exactly the given Gatekeeper ids, or throws
 * when `fail` is set, recording every check so a test can assert the subject
 */
const fakeStaffList = (staffIds: string[], { fail = false } = {}) => {
  const checks: Array<{ userId: string; object: string; level: string }> = [];
  return {
    checks,
    authz: {
      checkPermission: async (
        userId: string,
        resourceType: string,
        resourceId: string,
        permission: string,
      ) => {
        checks.push({
          userId,
          object: `${resourceType}:${resourceId}`,
          level: permission,
        });
        if (fail) throw new Error("warden unreachable");
        return staffIds.includes(userId);
      },
    },
  };
};

/** Shadow gate with no staff list, so the legacy domain rule alone decides */
const legacyGate = createStaffGate({
  gate: "test.beta-staff",
  mode: "shadow",
  authz: null,
});

/**
 * A fake db recording the values passed to insert, returning an approved row
 * that merges those values so the emit payload can be asserted. `existing`
 * controls whether a row is already present for the caller.
 */
const makeDb = (existing?: { id: string }) => {
  const calls: { inserted?: Record<string, unknown> } = {};
  const db = {
    calls,
    query: {
      testerApplicationTable: {
        findFirst: async () => existing,
      },
    },
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          calls.inserted = values;
          return [
            {
              id: "app1",
              userId: "u1",
              answers: (values as { answers?: unknown }).answers,
              status: "approved",
              reviewerNote: (values as { reviewerNote?: unknown }).reviewerNote,
              ndaAccepted: false,
              ndaVersion: null,
              ndaAcceptedAt: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ];
        },
      }),
    }),
  };
  return db;
};

describe("isLegacyDomainStaff", () => {
  test("matches a configured staff domain, case-insensitively", () => {
    expect(isLegacyDomainStaff("Alice@Omni.Dev", ["omni.dev"])).toBe(true);
    expect(isLegacyDomainStaff("bob@omni.dev", ["omni.dev"])).toBe(true);
  });

  test("does not match a non-staff domain", () => {
    expect(isLegacyDomainStaff("carol@example.com", ["omni.dev"])).toBe(false);
  });

  test("does not partial-match a lookalike domain", () => {
    expect(isLegacyDomainStaff("mallory@notomni.dev", ["omni.dev"])).toBe(
      false,
    );
    expect(isLegacyDomainStaff("mallory@omni.dev.evil.com", ["omni.dev"])).toBe(
      false,
    );
  });

  test("is false for empty or malformed addresses", () => {
    expect(isLegacyDomainStaff(null, ["omni.dev"])).toBe(false);
    expect(isLegacyDomainStaff(undefined, ["omni.dev"])).toBe(false);
    expect(isLegacyDomainStaff("", ["omni.dev"])).toBe(false);
    expect(isLegacyDomainStaff("no-at-sign", ["omni.dev"])).toBe(false);
    expect(isLegacyDomainStaff("trailing@", ["omni.dev"])).toBe(false);
  });
});

describe("isOmniStaff", () => {
  test("shadow mode returns the legacy domain decision, whatever the list says", async () => {
    const list = fakeStaffList(["gk-other"]);
    const gate = createStaffGate({
      gate: "test.beta-staff",
      mode: "shadow",
      authz: list.authz,
    });

    // domain staff, but not on the list: still staff
    expect(
      await isOmniStaff(
        { identityProviderId: "gk-u1", email: "staffer@omni.dev" },
        { domains: ["omni.dev"], gate },
      ),
    ).toBe(true);
    // on the list, but not domain staff: still not staff
    expect(
      await isOmniStaff(
        { identityProviderId: "gk-other", email: "other@example.com" },
        { domains: ["omni.dev"], gate },
      ),
    ).toBe(false);
  });

  test("shadow mode compares against the list by Gatekeeper id", async () => {
    const list = fakeStaffList([]);
    const gate = createStaffGate({
      gate: "test.beta-staff",
      mode: "shadow",
      authz: list.authz,
    });

    await isOmniStaff(
      { identityProviderId: "gk-u1", email: "staffer@omni.dev" },
      { domains: ["omni.dev"], gate },
    );
    // the compare runs in the background, let it settle
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(list.checks).toEqual([
      { userId: "gk-u1", object: "platform:omni", level: "staff" },
    ]);
  });

  test("enforce mode uses the staff list, not the email domain", async () => {
    const list = fakeStaffList(["gk-listed"]);
    const gate = createStaffGate({
      gate: "test.beta-staff",
      mode: "enforce",
      authz: list.authz,
    });

    expect(
      await isOmniStaff(
        { identityProviderId: "gk-listed", email: "listed@example.com" },
        { domains: ["omni.dev"], gate },
      ),
    ).toBe(true);
    // a domain email alone no longer makes someone staff
    expect(
      await isOmniStaff(
        { identityProviderId: "gk-former", email: "former@omni.dev" },
        { domains: ["omni.dev"], gate },
      ),
    ).toBe(false);
  });

  test("enforce mode denies when the staff list is unreachable", async () => {
    const list = fakeStaffList(["gk-u1"], { fail: true });
    const gate = createStaffGate({
      gate: "test.beta-staff",
      mode: "enforce",
      authz: list.authz,
    });

    expect(
      await isOmniStaff(
        { identityProviderId: "gk-u1", email: "staffer@omni.dev" },
        { domains: ["omni.dev"], gate },
      ),
    ).toBe(false);
  });

  test("enforce mode denies an anonymous caller without a lookup", async () => {
    const list = fakeStaffList(["gk-u1"]);
    const gate = createStaffGate({
      gate: "test.beta-staff",
      mode: "enforce",
      authz: list.authz,
    });

    expect(await isOmniStaff(null, { gate })).toBe(false);
    expect(list.checks).toEqual([]);
  });
});

describe("ensureStaffEnrollment", () => {
  test("inserts an approved row and emits once for a new staff caller", async () => {
    const emit = mock(
      (_event: {
        type: string;
        subject?: string;
        data: Record<string, unknown>;
      }) => Promise.resolve({}),
    );
    const db = makeDb();

    await ensureStaffEnrollment({
      observer,
      db: db as never,
      emit,
      domains: ["omni.dev"],
      gate: legacyGate,
    });

    expect(db.calls.inserted).toMatchObject({
      userId: "u1",
      status: "approved",
      answers: { note: "Omni staff (auto-approved)" },
      reviewerNote: "Omni staff (auto-approved)",
      ndaAccepted: false,
    });

    expect(emit).toHaveBeenCalledTimes(1);
    const event = emit.mock.calls[0]?.[0];
    if (!event) throw new Error("emit was not called with an event");
    expect(event.type).toBe("arbor.application.submitted");
    expect(event.subject).toBe("app1");
    expect(event.data).toEqual({
      applicationId: "app1",
      userId: "u1",
      identityProviderId: "gk-u1",
      handle: "staffer",
      email: "staffer@omni.dev",
      product: "arbor",
      answers: { note: "Omni staff (auto-approved)" },
      nda: { accepted: false, version: null, acceptedAt: null },
    });
  });

  test("is a no-op when the caller already has a row (never overrides)", async () => {
    const emit = mock(async () => ({}));
    const db = makeDb({ id: "existing" });

    await ensureStaffEnrollment({
      observer,
      db: db as never,
      emit,
      domains: ["omni.dev"],
      gate: legacyGate,
    });

    expect(db.calls.inserted).toBeUndefined();
    expect(emit).not.toHaveBeenCalled();
  });

  test("is a no-op for a non-staff caller", async () => {
    const emit = mock(async () => ({}));
    const db = makeDb();

    await ensureStaffEnrollment({
      observer: { ...observer, email: "outsider@example.com" },
      db: db as never,
      emit,
      domains: ["omni.dev"],
      gate: legacyGate,
    });

    expect(db.calls.inserted).toBeUndefined();
    expect(emit).not.toHaveBeenCalled();
  });

  test("is a no-op for an anonymous caller", async () => {
    const emit = mock(async () => ({}));
    const db = makeDb();

    await ensureStaffEnrollment({
      observer: null,
      db: db as never,
      emit,
      domains: ["omni.dev"],
      gate: legacyGate,
    });

    expect(db.calls.inserted).toBeUndefined();
    expect(emit).not.toHaveBeenCalled();
  });

  test("never throws when the db lookup fails", async () => {
    const emit = mock(async () => ({}));
    const db = {
      query: {
        testerApplicationTable: {
          findFirst: async () => {
            throw new Error("db down");
          },
        },
      },
      insert: () => {
        throw new Error("should not insert");
      },
    };

    await expect(
      ensureStaffEnrollment({
        observer,
        db: db as never,
        emit,
        domains: ["omni.dev"],
        gate: legacyGate,
      }),
    ).resolves.toBeUndefined();
    expect(emit).not.toHaveBeenCalled();
  });
  test("enforce mode enrolls a listed caller without a staff email", async () => {
    const emit = mock(async () => ({}));
    const db = makeDb();
    const gate = createStaffGate({
      gate: "test.beta-staff",
      mode: "enforce",
      authz: fakeStaffList(["gk-u1"]).authz,
    });

    await ensureStaffEnrollment({
      observer: { ...observer, email: "staffer@example.com" },
      db: db as never,
      emit,
      domains: ["omni.dev"],
      gate,
    });

    expect(db.calls.inserted).toMatchObject({
      userId: "u1",
      status: "approved",
    });
    expect(emit).toHaveBeenCalledTimes(1);
  });

  test("enforce mode skips a staff-domain caller missing from the list", async () => {
    const emit = mock(async () => ({}));
    const db = makeDb();
    const gate = createStaffGate({
      gate: "test.beta-staff",
      mode: "enforce",
      authz: fakeStaffList([]).authz,
    });

    await ensureStaffEnrollment({
      observer,
      db: db as never,
      emit,
      domains: ["omni.dev"],
      gate,
    });

    expect(db.calls.inserted).toBeUndefined();
    expect(emit).not.toHaveBeenCalled();
  });
});
