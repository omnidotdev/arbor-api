import { describe, expect, it } from "bun:test";

import { status } from "@grpc/grpc-js";

import describeGitError from "./describeGitError";
import gitFailureReason from "./gitFailureReason";

const remote = "https://git.example.com/acme/private-site.git";

describe("gitFailureReason", () => {
  it.each([
    [`fatal: Authentication failed for '${remote}/'`, "authentication failed"],
    [
      `fatal: unable to access '${remote}/': The requested URL returned error: 403`,
      "permission denied",
    ],
    [`fatal: repository '${remote}/' not found`, "repository not found"],
    ["fatal: not a git repository: '/srv/acme/site'", "not a git repository"],
    [
      "fatal: detected dubious ownership in repository at '/srv/acme/site'",
      "repository owned by another user",
    ],
    [
      " ! [rejected]        main -> main (non-fast-forward)",
      "branch has moved",
    ],
    ["fatal: write error: No space left on device", "disk full"],
  ])("names a known failure: %s", (stderr, reason) => {
    expect(gitFailureReason(stderr)).toBe(reason);
  });

  it("says nothing of a text it does not know", () => {
    expect(
      gitFailureReason("error: pathspec 'Dana Smith.md' did not match"),
    ).toBeUndefined();
  });
});

describe("describeGitError", () => {
  it("adds a known reason to what the error is", () => {
    const error = Object.assign(
      new Error(`13 INTERNAL: cannot lock ref 'refs/heads/private-branch'`),
      { code: status.INTERNAL },
    );

    expect(describeGitError(error)).toBe(
      "Error (code=INTERNAL): branch has moved",
    );
  });

  it("leaves out a text it does not know", () => {
    expect(describeGitError(new Error("private-branch"))).toBe("Error");
    expect(describeGitError("private-branch")).toBe("unknown error");
  });
});
