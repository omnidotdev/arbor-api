import * as fs from "node:fs";

import git from "isomorphic-git";

import {
  commitFilesViaBackend,
  getArborGitClient,
  isArborGitEnabled,
} from "./grpcClient";
import { getRepositoryPath } from "./storage.config";

import type { CommitFilesStatus } from "./grpcClient";

/**
 * Commit file contents to a branch without a push.
 *
 * A caller that holds a write credential but no clone (a product preparing a
 * fix branch, say) writes one commit of whole-file changes onto a branch. The
 * commit is built on `parentOid` and the branch moves by compare-and-swap:
 * creating it fails when it exists, and updating it fails when it no longer
 * points at the expected commit. Every update is therefore a fast-forward, the
 * same as an ordinary push, and history is never rewritten.
 *
 * Authorization (write, the credential's ref and path scope) is the caller's;
 * this validates the request and does the git work, on arbor-git when it is
 * configured and in process otherwise (local development)
 */

/** Most files one commit may change */
export const MAX_COMMIT_FILES = 100;

/** Largest content one file may carry, in bytes */
export const MAX_COMMIT_FILE_BYTES = 1024 * 1024;

/**
 * Largest content one commit may carry in total, in bytes. Keeps every request
 * inside arbor-git's default 4 MiB message limit with room for the envelope
 */
export const MAX_COMMIT_TOTAL_BYTES = 3 * 1024 * 1024;

/** Most commits this process runs at once, across every repository */
export const MAX_CONCURRENT_COMMITS = 8;

/** One file change: its full new content, or its removal */
export type CommitFileChange =
  | { path: string; content: Buffer }
  | { path: string; delete: true };

export interface CommitFilesInput {
  /** Short branch name (no refs/heads/) */
  branch: string;
  /** The commit the new tree is built on */
  parentOid: string;
  /** Null creates the branch; otherwise the branch must point here */
  expectedRefOid: string | null;
  message: string;
  author: { name: string; email: string };
  files: CommitFileChange[];
}

export interface CommitFilesResult {
  commitOid: string | null;
  status: CommitFilesStatus;
}

const OID_PATTERN = /^[0-9a-f]{40}$/;

/**
 * Why a repo-relative path cannot be committed, or null when it can. Paths
 * must already be normalized: no leading or trailing slash, no empty, `.` or
 * `..` segment, no `.git` segment in any case, no backslash or NUL. Mirrors
 * arbor-git's own check, so a refusal reads the same on either backend
 */
export const commitPathProblem = (path: string): string | null => {
  if (!path) return "a path is empty";
  if (Buffer.byteLength(path) > 4096)
    return `${path.slice(0, 40)}... is too long`;
  if (path.includes("\\") || path.includes("\0"))
    return `${path} contains a backslash or NUL`;
  if (path.startsWith("/") || path.endsWith("/"))
    return `${path} must be relative with no trailing slash`;

  for (const segment of path.split("/")) {
    if (!segment || segment === "." || segment === "..")
      return `${path} is not normalized`;
    if (segment.toLowerCase() === ".git") return `${path} is inside .git`;
  }

  return null;
};

/** Why a branch name cannot be written, or null when it can */
export const branchNameProblem = (branch: string): string | null => {
  if (!branch || branch.startsWith("refs/")) return "Invalid branch name";
  if (
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock") ||
    branch.endsWith(".") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    /[\s~^:?*[\\\0]/.test(branch) ||
    branch.split("/").some((segment) => segment.startsWith("."))
  )
    return "Invalid branch name";
  return null;
};

/**
 * Why a request cannot be committed, or null when it is well formed. Checked
 * before any object is written
 */
export const commitFilesProblem = (input: CommitFilesInput): string | null => {
  const branchProblem = branchNameProblem(input.branch);
  if (branchProblem) return branchProblem;
  if (!OID_PATTERN.test(input.parentOid)) return "Invalid parent commit";
  if (input.expectedRefOid !== null && !OID_PATTERN.test(input.expectedRefOid))
    return "Invalid expected head";
  // An update only fast-forwards: it builds on the head it expects to replace
  if (input.expectedRefOid !== null && input.parentOid !== input.expectedRefOid)
    return "An update must build on the branch's current head (parentOid equal to expectedRefOid)";
  if (!input.message.trim()) return "A commit message is required";
  if (!input.author.name.trim() || !input.author.email.trim())
    return "A commit author is required";
  if (/[<>\n\0]/.test(input.author.name + input.author.email))
    return "Invalid commit author";

  if (input.files.length === 0) return "At least one file is required";
  if (input.files.length > MAX_COMMIT_FILES)
    return `At most ${MAX_COMMIT_FILES} files per commit`;

  const seen = new Set<string>();
  let totalBytes = 0;
  for (const file of input.files) {
    const problem = commitPathProblem(file.path);
    if (problem) return `Invalid path: ${problem}`;
    if (seen.has(file.path)) return `Invalid path: ${file.path} appears twice`;
    seen.add(file.path);
    if ("content" in file && file.content.length > MAX_COMMIT_FILE_BYTES)
      return `${file.path} is larger than ${MAX_COMMIT_FILE_BYTES} bytes`;
    if ("content" in file) totalBytes += file.content.length;
  }
  if (totalBytes > MAX_COMMIT_TOTAL_BYTES)
    return `A commit may carry at most ${MAX_COMMIT_TOTAL_BYTES} bytes of content`;

  // One path may not be both a file and a directory of another
  for (const path of seen) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join("/")))
        return `Invalid path: ${path} conflicts with ${parts.slice(0, i).join("/")}`;
    }
  }

  return null;
};

/** A user-facing message thrown for a request git refused */
export class CommitFilesError extends Error {}

type TreeEntry = Awaited<ReturnType<typeof git.readTree>>["tree"][number];

/**
 * Apply changes under one tree level, recursively, writing new trees.
 * Returns the new tree oid, or null when the level ends up empty
 */
const applyToTree = async (
  gitdir: string,
  treeOid: string | null,
  changes: Array<{ segments: string[]; change: CommitFileChange }>,
): Promise<string | null> => {
  const entries = new Map<string, TreeEntry>();
  if (treeOid) {
    const { tree } = await git.readTree({ fs, gitdir, oid: treeOid });
    for (const entry of tree) entries.set(entry.path, entry);
  }

  const nested = new Map<
    string,
    Array<{ segments: string[]; change: CommitFileChange }>
  >();

  for (const item of changes) {
    const [head, ...rest] = item.segments as [string, ...string[]];
    const existing = entries.get(head);

    if (rest.length) {
      if (existing && existing.type !== "tree")
        throw new CommitFilesError(
          `Invalid path: ${item.change.path} runs through a file`,
        );
      nested.set(head, [
        ...(nested.get(head) ?? []),
        { segments: rest, change: item.change },
      ]);
      continue;
    }

    if (existing && existing.type !== "blob")
      throw new CommitFilesError(
        `Invalid path: ${item.change.path} is not a regular file`,
      );
    if (existing && existing.mode === "120000")
      throw new CommitFilesError(
        `Invalid path: ${item.change.path} is a symbolic link`,
      );

    if ("delete" in item.change) {
      if (!existing)
        throw new CommitFilesError(`${item.change.path} does not exist`);
      entries.delete(head);
      continue;
    }

    const oid = await git.writeBlob({
      fs,
      gitdir,
      blob: new Uint8Array(item.change.content),
    });
    entries.set(head, {
      mode: existing?.mode ?? "100644",
      path: head,
      oid,
      type: "blob",
    });
  }

  for (const [name, subChanges] of nested) {
    const existing = entries.get(name);
    const subtree = await applyToTree(
      gitdir,
      existing?.oid ?? null,
      subChanges,
    );
    if (subtree)
      entries.set(name, {
        mode: "040000",
        path: name,
        oid: subtree,
        type: "tree",
      });
    else entries.delete(name);
  }

  if (!entries.size) return null;
  return git.writeTree({ fs, gitdir, tree: [...entries.values()] });
};

/** Why the branch cannot take the commit, or null when it can */
const refRefusal = async (
  gitdir: string,
  ref: string,
  expectedRefOid: string | null,
): Promise<"ref-exists" | "ref-moved" | null> => {
  const current = await git.resolveRef({ fs, gitdir, ref }).catch(() => null);
  if (expectedRefOid === null && current) return "ref-exists";
  if (expectedRefOid !== null && current !== expectedRefOid) return "ref-moved";
  return null;
};

/**
 * In-process CommitFiles for local development (no arbor-git). The ref check
 * and write are two steps here, so unlike arbor-git it is not atomic against a
 * writer outside this process (a push); `commitFiles` serializes the ones
 * inside it. Production always runs on arbor-git
 */
const commitFilesInProcess = async (
  owner: string,
  repo: string,
  input: CommitFilesInput,
): Promise<CommitFilesResult> => {
  const gitdir = getRepositoryPath(owner, repo);
  const ref = `refs/heads/${input.branch}`;

  // Refuse a stale or clashing ref before writing any object
  const refusal = await refRefusal(gitdir, ref, input.expectedRefOid);
  if (refusal) return { commitOid: null, status: refusal };

  let parentTree: string;
  try {
    const { commit } = await git.readCommit({
      fs,
      gitdir,
      oid: input.parentOid,
    });
    parentTree = commit.tree;
  } catch {
    throw new CommitFilesError("Parent commit not found");
  }

  const treeOid = await applyToTree(
    gitdir,
    parentTree,
    input.files.map((change) => ({ segments: change.path.split("/"), change })),
  );
  const finalTree = treeOid ?? (await git.writeTree({ fs, gitdir, tree: [] }));
  if (finalTree === parentTree) return { commitOid: null, status: "unchanged" };

  // Again, as late as possible: the in-process path takes no ref lock
  const lateRefusal = await refRefusal(gitdir, ref, input.expectedRefOid);
  if (lateRefusal) return { commitOid: null, status: lateRefusal };

  const now = Math.floor(Date.now() / 1000);
  const signature = { ...input.author, timestamp: now, timezoneOffset: 0 };
  const message = input.message.endsWith("\n")
    ? input.message
    : `${input.message}\n`;
  const commitOid = await git.writeCommit({
    fs,
    gitdir,
    commit: {
      tree: finalTree,
      parent: [input.parentOid],
      author: signature,
      committer: signature,
      message,
    },
  });
  await git.writeRef({ fs, gitdir, ref, value: commitOid, force: true });

  return { commitOid, status: "committed" };
};

/** Commits running or queued in this process */
let commitsInFlight = 0;

/** The tail of each repository's queue, so its commits take turns */
const repositoryQueues = new Map<string, Promise<unknown>>();

/**
 * Run one repository's commits one at a time, and refuse once this process
 * has `MAX_CONCURRENT_COMMITS` running or queued
 */
const withCommitSlot = async <T>(
  key: string,
  run: () => Promise<T>,
): Promise<T> => {
  if (commitsInFlight >= MAX_CONCURRENT_COMMITS)
    throw new CommitFilesError("Committing is busy, try again");
  commitsInFlight++;

  const previous = repositoryQueues.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(run);
  const tail = current.catch(() => undefined);
  repositoryQueues.set(key, tail);
  try {
    return await current;
  } finally {
    commitsInFlight--;
    if (repositoryQueues.get(key) === tail) repositoryQueues.delete(key);
  }
};

/**
 * Commit the changes onto the branch. Throws `CommitFilesError` with a
 * user-facing message for a request git refused (invalid input, a missing
 * parent, a path that is not a regular file) or one that has to wait (the
 * branch or the service is busy); any other error is internal
 */
export const commitFiles = async (
  owner: string,
  repo: string,
  input: CommitFilesInput,
): Promise<CommitFilesResult> => {
  const problem = commitFilesProblem(input);
  if (problem) throw new CommitFilesError(problem);

  return withCommitSlot(`${owner}/${repo}`, () =>
    commitFilesOnBackend(owner, repo, input),
  );
};

const commitFilesOnBackend = async (
  owner: string,
  repo: string,
  input: CommitFilesInput,
): Promise<CommitFilesResult> => {
  const client = getArborGitClient();
  if (isArborGitEnabled() && client) {
    try {
      return await commitFilesViaBackend(client, owner, repo, input);
    } catch (error) {
      const code = (error as { code?: number } | null)?.code;
      // INVALID_ARGUMENT, NOT_FOUND: the request, not the service
      if (code === 3) throw new CommitFilesError("Invalid commit request");
      if (code === 5) throw new CommitFilesError("Parent commit not found");
      // RESOURCE_EXHAUSTED: arbor-git is at its commit limit, retry
      if (code === 8)
        throw new CommitFilesError("Committing is busy, try again");
      // ABORTED: another writer holds the branch, retry
      if (code === 10)
        throw new CommitFilesError("The branch is busy, try again");
      throw error;
    }
  }

  return commitFilesInProcess(owner, repo, input);
};
