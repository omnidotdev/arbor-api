import { describe, expect, test } from "bun:test";

import { composeApplicationReceivedEmail } from "./betaEmails";

const APP_URL = "https://arbor.omni.dev";

describe("composeApplicationReceivedEmail", () => {
  test("addresses the applicant with a received-confirmation subject", () => {
    const email = composeApplicationReceivedEmail({
      to: "dev@example.com",
      appUrl: APP_URL,
    });

    expect(email.to).toBe("dev@example.com");
    expect(email.subject).toMatch(/received|application/i);
    expect(email.html).toBe(true);
  });

  test("links the application status page", () => {
    const email = composeApplicationReceivedEmail({
      to: "dev@example.com",
      appUrl: `${APP_URL}/`,
    });

    expect(email.body).toContain(`href="${APP_URL}/apply"`);
  });
});
