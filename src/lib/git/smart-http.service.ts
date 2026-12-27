import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import describeGitError from "lib/logging/describeGitError";
import gitFailureReason from "lib/logging/gitFailureReason";
import {
  advertiseRefsViaBackend,
  getArborGitClient,
  receivePackViaBackend,
  uploadPackViaBackend,
} from "./grpcClient";
import { getRepositoryPath } from "./storage.config";

import type { Client } from "@grpc/grpc-js";
import type { ScopeBounds } from "./receivePackGuard";

/** How much of what git writes about a failure is kept to tell its reason */
const MAX_STDERR_LENGTH = 4096;

/** Absolute path to this project's git hooks (contains `pre-receive`) */
export const HOOKS_DIR = join(dirname(fileURLToPath(import.meta.url)), "hooks");

/**
 * Build the pattern environment the pre-receive hook reads.
 *
 * Returns `{}` when there is nothing to enforce (`bounds` is null). Otherwise the
 * repository's ref/path patterns travel in `ARBOR_REF_PATTERNS` /
 * `ARBOR_PATH_PATTERNS`; an unconfined dimension is omitted, which the hook reads
 * as null (all). `core.hooksPath` itself is set on the spawn argv via
 * `git -c` (see `executeGitService`), which is the only form local push and the
 * plumbing both honor; env-provided `core.hooksPath` is silently ignored.
 */
export const buildReceivePackHookEnv = (
  bounds: ScopeBounds | null,
): Record<string, string> => {
  if (!bounds) return {};

  const env: Record<string, string> = {};

  if (bounds.refPatterns !== null)
    env.ARBOR_REF_PATTERNS = JSON.stringify(bounds.refPatterns);
  if (bounds.pathPatterns !== null)
    env.ARBOR_PATH_PATTERNS = JSON.stringify(bounds.pathPatterns);

  return env;
};

/**
 * Git Smart HTTP Protocol Service.
 *
 * Implements the Git Smart HTTP protocol for clone, push, and pull operations.
 * With the arbor-git backend configured every exchange (advertisement,
 * upload-pack, receive-pack) is served by arbor-git over gRPC and never touches
 * the local `GIT_REPOS_PATH` copy, even when the backend errors. Without it, this
 * shells out to the git plumbing against the local repositories.
 *
 * @see https://git-scm.com/docs/http-protocol
 * @see https://git-scm.com/book/en/v2/Git-on-the-Server-Smart-HTTP
 */

export type GitService = "git-upload-pack" | "git-receive-pack";

/**
 * Validate and parse git service name from query parameter.
 */
export function parseGitService(
  service: string | undefined,
): GitService | null {
  if (service === "git-upload-pack" || service === "git-receive-pack") {
    return service;
  }
  return null;
}

/**
 * Get content type for git service.
 */
export function getServiceContentType(service: GitService): string {
  return `application/x-${service}-advertisement`;
}

/**
 * Get result content type for git service.
 */
export function getServiceResultContentType(service: GitService): string {
  return `application/x-${service}-result`;
}

/**
 * Create a pkt-line formatted string.
 * Pkt-line format: 4 hex digits length + data + LF
 */
function pktLine(data: string): string {
  const length = data.length + 5; // +4 for length prefix, +1 for LF
  return `${length.toString(16).padStart(4, "0")}${data}\n`;
}

/**
 * Flush packet (0000).
 */
const PKT_FLUSH = "0000";

/** Collect a request body into one buffer for the backend's framed stream. */
const toBuffer = async (input: Buffer | Readable): Promise<Buffer> => {
  if (Buffer.isBuffer(input)) return input;

  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
};

/**
 * Advertise refs for a git service.
 * Used by: GET /info/refs?service=git-upload-pack (or git-receive-pack)
 */
export async function advertiseRefs(
  owner: string,
  repo: string,
  service: GitService,
  backend: Client | null = getArborGitClient(),
): Promise<{ data: Buffer; success: boolean }> {
  if (backend) {
    // the backend returns the raw `--advertise-refs` bytes; assemble the same
    // announcement + flush the in-process path builds below so the wire response
    // is identical. `service` is `git-upload-pack`/`git-receive-pack`; the backend
    // wants the bare plumbing name
    const gitOutput = await advertiseRefsViaBackend(
      backend,
      owner,
      repo,
      service.replace(/^git-/, "") as "upload-pack" | "receive-pack",
    );

    // a backend error fails the request: the local copy is not the repository
    // of record, so falling back would advertise stale or missing refs
    if (!gitOutput) return { data: Buffer.alloc(0), success: false };

    return {
      data: Buffer.concat([
        Buffer.from(pktLine(`# service=${service}`)),
        Buffer.from(PKT_FLUSH),
        gitOutput,
      ]),
      success: true,
    };
  }

  const repoPath = getRepositoryPath(owner, repo);

  return new Promise((resolve) => {
    const args = ["--stateless-rpc", "--advertise-refs", repoPath];
    const gitProcess = spawn(service, args, {
      env: { ...process.env, GIT_PROTOCOL: "version=2" },
    });

    const chunks: Buffer[] = [];
    let stderr = "";

    gitProcess.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    gitProcess.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-MAX_STDERR_LENGTH);
    });

    gitProcess.on("close", (code) => {
      if (code !== 0) {
        console.error(
          `[git ${service}] exited with code ${code}: ${gitFailureReason(stderr) ?? "unknown reason"}`,
        );
        resolve({ data: Buffer.alloc(0), success: false });
        return;
      }

      // Build the advertise response
      // Format: service announcement + refs from git
      const serviceAnnouncement = pktLine(`# service=${service}`);
      const gitOutput = Buffer.concat(chunks);

      const result = Buffer.concat([
        Buffer.from(serviceAnnouncement),
        Buffer.from(PKT_FLUSH),
        gitOutput,
      ]);

      resolve({ data: result, success: true });
    });

    gitProcess.on("error", (err) => {
      console.error(`[git ${service}] error:`, describeGitError(err));
      resolve({ data: Buffer.alloc(0), success: false });
    });
  });
}

/**
 * Execute git-upload-pack (for clone/fetch/pull).
 *
 * When the arbor-git backend is configured this is always delegated to arbor-git
 * over gRPC (a streamed body is buffered first); otherwise it runs the in-process
 * `git-upload-pack`. The auth/visibility gate in front of this call is unchanged
 * either way.
 */
export async function uploadPack(
  owner: string,
  repo: string,
  input: Buffer | Readable,
  backend: Client | null = getArborGitClient(),
): Promise<{ data: Buffer; success: boolean }> {
  if (backend) {
    return uploadPackViaBackend(backend, owner, repo, await toBuffer(input));
  }
  return executeGitService(owner, repo, "git-upload-pack", input);
}

/**
 * Execute git-receive-pack (for push).
 *
 * When `bounds` is provided the spawn is pointed at the pre-receive credential
 * boundary (see `buildReceivePackHookEnv`), which enforces the token's ref/path
 * confinement against the actual pushed objects. Null bounds means unconfined
 * and the push runs exactly as before.
 */
export async function receivePack(
  owner: string,
  repo: string,
  input: Buffer | Readable | AsyncIterable<Buffer>,
  bounds: ScopeBounds | null = null,
  userId = "",
  protectedRefPatterns: string[] = [],
  backend: Client | null = getArborGitClient(),
): Promise<{ data: Buffer; success: boolean }> {
  // Confined and unconfined pushes both route to the backend: the token's bounds
  // and the repository's protected branches travel in the init and arbor-git
  // enforces them against the actual pushed objects via its own pre-receive
  // boundary hook. A push must never land in the local copy while the backend is
  // configured, so the in-process path runs only when it is not
  if (backend) {
    return receivePackViaBackend(
      backend,
      owner,
      repo,
      userId,
      input,
      bounds,
      protectedRefPatterns,
    );
  }
  return executeGitService(
    owner,
    repo,
    "git-receive-pack",
    Buffer.isBuffer(input) || input instanceof Readable
      ? input
      : Readable.from(input),
    bounds,
    protectedRefPatterns,
  );
}

/**
 * Execute a git service command with input data.
 */
async function executeGitService(
  owner: string,
  repo: string,
  service: GitService,
  input: Buffer | Readable,
  bounds: ScopeBounds | null = null,
  protectedRefPatterns: string[] = [],
): Promise<{ data: Buffer; success: boolean }> {
  const repoPath = getRepositoryPath(owner, repo);

  return new Promise((resolve) => {
    // Run receive-pack through `git -c core.hooksPath` when there is anything to
    // enforce (a confined token OR protected branches) so the boundary hook fires.
    // `-c` applies config to the very process running the hook, which is the only
    // form honored here (an env-provided core.hooksPath is ignored). Pushes with
    // nothing to enforce and every fetch spawn the plumbing binary directly
    const enforce =
      service === "git-receive-pack" &&
      (bounds !== null || protectedRefPatterns.length > 0);
    const command = enforce ? "git" : service;
    const args = enforce
      ? [
          "-c",
          `core.hooksPath=${HOOKS_DIR}`,
          "receive-pack",
          "--stateless-rpc",
          repoPath,
        ]
      : ["--stateless-rpc", repoPath];

    const gitProcess = spawn(command, args, {
      env: {
        ...process.env,
        GIT_PROTOCOL: "version=2",
        ...buildReceivePackHookEnv(bounds),
        ...(protectedRefPatterns.length > 0
          ? {
              ARBOR_PROTECTED_REF_PATTERNS:
                JSON.stringify(protectedRefPatterns),
            }
          : {}),
      },
    });

    const chunks: Buffer[] = [];
    let stderr = "";

    gitProcess.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    gitProcess.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-MAX_STDERR_LENGTH);
    });

    gitProcess.on("close", (code) => {
      if (code !== 0) {
        console.error(
          `[git ${service}] exited with code ${code}: ${gitFailureReason(stderr) ?? "unknown reason"}`,
        );
        resolve({ data: Buffer.alloc(0), success: false });
        return;
      }

      resolve({ data: Buffer.concat(chunks), success: true });
    });

    gitProcess.on("error", (err) => {
      console.error(`[git ${service}] error:`, describeGitError(err));
      resolve({ data: Buffer.alloc(0), success: false });
    });

    // Write input data to stdin
    if (Buffer.isBuffer(input)) {
      gitProcess.stdin.end(input);
    } else {
      // A body that fails mid-way (over the size cap, or the client went away)
      // kills the process so it never waits on a stdin that will not end
      input.on("error", () => gitProcess.kill());
      input.pipe(gitProcess.stdin);
    }
  });
}
