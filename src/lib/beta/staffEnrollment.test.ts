import { describe, expect, mock, test } from "bun:test";

import { createStaffGate } from "@omnidotdev/providers";

import {
  betaStaffGate,
  ensureStaffEnrollment,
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

/** An enforce gate backed by a fake staff list holding the given Gatekeeper ids */
const listGate = (staffIds: string[], { fail = false } = {}) =>
  createStaffGate({
    gate: "test.beta-staff",
    mode: "enforce",
    authz: fakeStaffList(staffIds, { fail }).authz,
  });

/** The staff list holds the test observer */
const staffGate = listGate(["gk-u1"]);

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

describe("betaStaffGate", () => {
  test("refuses to build without a configured staff list", () => {
    // the test env sets neither AUTHZ_API_URL nor AUTHZ_SERVICE_KEY
    expect(() => betaStaffGate()).toThrow("staff list is not configured");
  });
});

describe("isOmniStaff", () => {
  test("admits a caller on the staff list, checked by Gatekeeper id", async () => {
    const list = fakeStaffList(["gk-listed"]);
    const gate = createStaffGate({
      gate: "test.beta-staff",
      mode: "enforce",
      authz: list.authz,
    });

    expect(
      await isOmniStaff({ identityProviderId: "gk-listed" }, { gate }),
    ).toBe(true);
    expect(list.checks).toEqual([
      { userId: "gk-listed", object: "platform:omni", level: "staff" },
    ]);
  });

  test("denies a caller missing from the list, even with an omni.dev email", async () => {
    const caller = {
      identityProviderId: "gk-former",
      email: "former@omni.dev",
    };

    expect(await isOmniStaff(caller, { gate: listGate(["gk-listed"]) })).toBe(
      false,
    );
  });

  test("denies when the staff list is unreachable", async () => {
    expect(
      await isOmniStaff(
        { identityProviderId: "gk-u1" },
        { gate: listGate(["gk-u1"], { fail: true }) },
      ),
    ).toBe(false);
  });

  test("denies an anonymous caller or one without a Gatekeeper id, without a lookup", async () => {
    const list = fakeStaffList(["gk-u1"]);
    const gate = createStaffGate({
      gate: "test.beta-staff",
      mode: "enforce",
      authz: list.authz,
    });

    expect(await isOmniStaff(null, { gate })).toBe(false);
    expect(await isOmniStaff({ identityProviderId: null }, { gate })).toBe(
      false,
    );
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
      gate: staffGate,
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
      gate: staffGate,
    });

    expect(db.calls.inserted).toBeUndefined();
    expect(emit).not.toHaveBeenCalled();
  });

  test("is a no-op for a caller missing from the staff list", async () => {
    const emit = mock(async () => ({}));
    const db = makeDb();

    await ensureStaffEnrollment({
      observer: { ...observer, identityProviderId: "gk-outsider" },
      db: db as never,
      emit,
      gate: staffGate,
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
      gate: staffGate,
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
        gate: staffGate,
      }),
    ).resolves.toBeUndefined();
    expect(emit).not.toHaveBeenCalled();
  });
  test("enrolls a listed caller without an omni.dev email", async () => {
    const emit = mock(async () => ({}));
    const db = makeDb();
    const gate = listGate(["gk-u1"]);

    await ensureStaffEnrollment({
      observer: { ...observer, email: "staffer@example.com" },
      db: db as never,
      emit,
      gate,
    });

    expect(db.calls.inserted).toMatchObject({
      userId: "u1",
      status: "approved",
    });
    expect(emit).toHaveBeenCalledTimes(1);
  });

  test("skips an omni.dev caller missing from the list", async () => {
    const emit = mock(async () => ({}));
    const db = makeDb();
    const gate = listGate([]);

    await ensureStaffEnrollment({
      observer,
      db: db as never,
      emit,
      gate,
    });

    expect(db.calls.inserted).toBeUndefined();
    expect(emit).not.toHaveBeenCalled();
  });

  test("skips enrollment when the staff list is unreachable", async () => {
    const emit = mock(async () => ({}));
    const db = makeDb();

    await ensureStaffEnrollment({
      observer,
      db: db as never,
      emit,
      gate: listGate(["gk-u1"], { fail: true }),
    });

    expect(db.calls.inserted).toBeUndefined();
    expect(emit).not.toHaveBeenCalled();
  });
});
