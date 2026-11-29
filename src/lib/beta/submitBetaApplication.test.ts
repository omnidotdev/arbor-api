import { describe, expect, mock, test } from "bun:test";

import {
  betaApplicationSchemaRegistrations,
  submitBetaApplication,
} from "./submitBetaApplication";

import type { EventInput } from "@omnidotdev/providers/events";

const submission = {
  product: "arbor",
  applicationId: "app1",
  userId: "u1",
  identityProviderId: "gk-u1",
  handle: "octocat",
  email: "octocat@example.com",
  answers: { useCase: "ci" },
  nda: { accepted: true, version: "1.0", acceptedAt: null },
};

describe("submitBetaApplication", () => {
  test("adds the Gatekeeper id to the shared application payload", async () => {
    const emit = mock(async (_event: EventInput) => ({}));

    await submitBetaApplication(emit, submission);

    expect(emit).toHaveBeenCalledTimes(1);
    const event = emit.mock.calls[0]?.[0];
    if (!event) throw new Error("emit was not called with an event");
    expect(event.type).toBe("arbor.application.submitted");
    expect(event.subject).toBe("app1");
    expect(event.data).toEqual({
      product: "arbor",
      applicationId: "app1",
      userId: "u1",
      identityProviderId: "gk-u1",
      handle: "octocat",
      email: "octocat@example.com",
      answers: { useCase: "ci" },
      nda: { accepted: true, version: "1.0", acceptedAt: null },
    });
  });

  test("keeps the shared contract's validation", async () => {
    const emit = mock(async (_event: EventInput) => ({}));

    await expect(
      submitBetaApplication(emit, { ...submission, userId: "" }),
    ).rejects.toThrow("userId is required");
    expect(emit).not.toHaveBeenCalled();
  });
});

describe("betaApplicationSchemaRegistrations", () => {
  test("registers version 1, then version 2 with an optional Gatekeeper id", () => {
    const [v1, v2] = betaApplicationSchemaRegistrations("arbor", "omni.arbor");

    expect(v1?.name).toBe("arbor.application.submitted");
    expect(v1?.version).toBe(1);
    expect(v2?.name).toBe("arbor.application.submitted");
    expect(v2?.version).toBe(2);
    expect(v2?.compatibilityMode).toBe("backward");

    const schema = v2?.payloadSchema as {
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(schema.properties.identityProviderId).toEqual({
      type: "string",
      minLength: 1,
    });
    // optional, so version 1 events still validate
    expect(schema.required).not.toContain("identityProviderId");
    // the shared v1 schema is not mutated
    const v1Schema = v1?.payloadSchema as {
      properties: Record<string, unknown>;
    };
    expect(v1Schema.properties.identityProviderId).toBeUndefined();
  });
});
