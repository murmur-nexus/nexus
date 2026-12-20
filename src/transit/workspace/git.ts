// Runs git for the git providers (`git-worktree`, `git-clone`): execFile, never a
// shell, with the variables that would point git at some other repository
// removed, and hardened for a repository a capsule could write (`untrustedRepo`).
// Also what both providers share: reading the source checkout from
// config, and parsing what git prints.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { WorkspaceError } from "./errors.js";
import { isInside, lstatOrNull, realPathOf, sortedPaths } from "./paths.js";
import type { DroppedCommit, EntryPointOptions, ResetOptions, WorkspaceContext, WorkspaceEntryPoint, WorkspaceFileCommit, WorkspaceSnapshot } from "./types.js";
import { errorMessage } from "../../util.js";

/**
 * How to run git. `untrustedRepo` marks a repository whose `.git` a capsule can
 * write: git then runs no hook, fsmonitor or submodule recursion from it, and
 * reads neither the user's global nor the system config. `indexFile` is an
 * absolute path git uses as its index instead of the repository's own
 * (`GIT_INDEX_FILE`, set after the inherited one is removed).
 */
export type GitCtx = Pick<WorkspaceContext, "env" | "gitBinary"> & {
  untrustedRepo?: boolean;
  indexFile?: string;
  /**
   * When set, git is killed once this many milliseconds pass and the call
   * rejects with `GitTimeoutError`. For commands that contact a remote. A helper
   * git started (ssh, git-remote-https) is killed only with `ownGroup`; without
   * it, the call ends when the last helper holding git's output ends.
   */
  timeoutMs?: number;
  /**
   * With `timeoutMs`: git leads a session and process group of its own, and the
   * timeout kills the whole group. A signal sent to nexus's group, such as
   * Ctrl+C, then does not reach git, and no helper can ask at the terminal.
   */
  ownGroup?: boolean;
};

/** A git run that `GitCtx.timeoutMs` stopped before it finished. */
export class GitTimeoutError extends WorkspaceError {
  readonly timeoutMs: number;

  constructor(command: string, timeoutMs: number) {
    super("provider-failed", `${command} did not finish in ${timeoutMs / 1000} s`);
    this.name = "GitTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/** GitHub's token shapes: classic and app tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`) and fine-grained ones (`github_pat_`). */
const GITHUB_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{1,255}|github_pat_[A-Za-z0-9_]{1,255})\b/g;

/**
 * `text` with the userinfo of every `scheme://userinfo@` replaced by `***`
 * (`https://u:p@h/x` → `https://***@h/x`), so a URL's user name and password
 * are never printed, and every GitHub token (`ghp_…`, `gho_…`, `ghu_…`,
 * `ghs_…`, `ghr_…`, `github_pat_…`) anywhere else replaced by `***`. An
 * scp-style `git@host:path` and a plain path are left as they are. Pure.
 */
export function redactUrl(text: string): string {
  return text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#\s@]*@/g, "$1***@").replace(GITHUB_TOKEN, "***");
}

/**
 * Why a fetch from origin was refused, read from git's words:
 * `no-credentials` (git had none and may not prompt), `credentials-refused`
 * (origin rejected the one git offered), `wrong-scope` (accepted, but HTTP
 * 403) and `no-access` (origin says the repository does not exist, which is
 * also how GitHub answers a credential that cannot see a private one).
 */
export type FetchFailureCause = "no-credentials" | "credentials-refused" | "wrong-scope" | "no-access";

const FETCH_FAILURE_PATTERNS: ReadonlyArray<readonly [FetchFailureCause, readonly RegExp[]]> = [
  ["no-credentials", [/could not read Username/, /could not read Password/, /terminal prompts disabled/]],
  ["credentials-refused", [/Authentication failed for/, /Invalid username or password/, /returned error: 401/]],
  ["wrong-scope", [/returned error: 403/, /Permission to \S+ denied/, /Write access to repository not granted/]],
  ["no-access", [/^remote: Repository not found/m, /repository '[^']*' not found/, /returned error: 404/]],
];

/**
 * The cause of a failed fetch from what git said, checked in the order of
 * `FetchFailureCause`'s causes; null for anything else (a missing local path,
 * a network failure, a timeout). Pure.
 */
export function classifyFetchFailure(said: string): FetchFailureCause | null {
  for (const [cause, patterns] of FETCH_FAILURE_PATTERNS) {
    if (patterns.some((p) => p.test(said))) return cause;
  }
  return null;
}

/** One sentence per cause: what happened and what the person does next. */
export const FETCH_FAILURE_TEXT: Readonly<Record<FetchFailureCause, string>> = Object.freeze({
  "no-credentials":
    "git found no credential for this URL and nexus never prompts for one; set up a credential helper so that a plain `git fetch` of it works in a terminal without a prompt (for GitHub, `gh auth setup-git`)",
  "credentials-refused": "origin rejected the credential git offered as wrong or expired; renew it in your credential helper",
  "wrong-scope":
    "the credential was accepted but may not read this repository (HTTP 403); a GitHub token needs read access to the repository's contents (fine-grained: Contents read; classic: the repo scope)",
  "no-access":
    "origin says there is no such repository, which is also what GitHub answers a credential that cannot see a private repository; check the URL and that the credential has access to it",
});

const FETCH_FAILURE_LABEL: Readonly<Record<FetchFailureCause, string>> = {
  "no-credentials": "no credentials",
  "credentials-refused": "credential refused",
  "wrong-scope": "wrong scope",
  "no-access": "no access",
};

/**
 * A failed fetch's words for a message, on one line with URLs' credentials
 * and GitHub tokens redacted: `<label>: <what to do>; git said: <git's words>`
 * when `classifyFetchFailure` knows the cause, else git's words alone. Pure.
 */
export function describeFetchFailure(said: string): string {
  const words = oneLine(redactUrl(said));
  const cause = classifyFetchFailure(said);
  return cause === null ? words : `${FETCH_FAILURE_LABEL[cause]}: ${FETCH_FAILURE_TEXT[cause]}; git said: ${words}`;
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

const STRIPPED_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
] as const;

/** Command-line config that outranks a repository's own, for `untrustedRepo`. */
const UNTRUSTED_REPO_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "submodule.recurse=false"] as const;

function gitEnv(ctx: GitCtx): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(ctx.env ?? process.env) };
  for (const name of STRIPPED_ENV) delete env[name];
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  if (ctx.untrustedRepo === true) {
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_CONFIG_GLOBAL = "/dev/null";
  }
  if (ctx.indexFile !== undefined) env.GIT_INDEX_FILE = ctx.indexFile;
  return env;
}

/**
 * `git -C <dir> <args…>`, preceded by `UNTRUSTED_REPO_ARGS` for `untrustedRepo`.
 * Resolves with git's exit code whatever it is; only a git that cannot be run at
 * all rejects, with `provider-failed`. Messages name the command without the
 * hardening flags.
 */
export function runGit(ctx: GitCtx, dir: string, args: readonly string[]): Promise<GitResult> {
  return execGit(ctx, dir, args, 16 * 1024 * 1024).then(({ code, stdout, stderr }) => ({ code, stdout: stdout.toString("utf8"), stderr }));
}

/** `runGitBytes`'s result: git's stdout as bytes, untouched. */
interface GitBytesResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** The most `runGitBytes` reads from git's stdout: a deliverable's hash cap. */
const GIT_BYTES_MAX = 64 * 1024 * 1024;

/**
 * `runGit` with stdout kept as bytes, for reading an object's content exactly
 * (`git cat-file blob`). Output above `GIT_BYTES_MAX` rejects with
 * `provider-failed`, as does a git that cannot be run.
 */
function runGitBytes(ctx: GitCtx, dir: string, args: readonly string[]): Promise<GitBytesResult> {
  return execGit(ctx, dir, args, GIT_BYTES_MAX);
}

/**
 * `execFile` for a command that leads a process group of its own, which
 * `execFile` cannot make (it drops `detached`). `done` gets what `execFile`
 * gives: an error whose `code` is the exit code, or a word when the command did
 * not run or printed more than `maxBuffer`.
 */
function execInOwnGroup(
  binary: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; maxBuffer: number },
  done: (err: Error | null, stdout: Buffer, stderr: Buffer) => void,
): ChildProcess {
  const child = spawn(binary, args, { env: options.env, detached: true });
  const out: Buffer[] = [];
  const said: Buffer[] = [];
  let failure: Error | null = null;
  const keep = (into: Buffer[]) => {
    let size = 0;
    return (chunk: Buffer) => {
      size += chunk.length;
      if (size <= options.maxBuffer) into.push(chunk);
      else if (failure === null) {
        failure = Object.assign(new Error("it printed too much"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
        killGroup(child);
      }
    };
  };
  child.stdout.on("data", keep(out));
  child.stderr.on("data", keep(said));
  let ended = false;
  const end = (err: Error | null) => {
    if (ended) return;
    ended = true;
    done(err, Buffer.concat(out), Buffer.concat(said));
  };
  child.on("error", end);
  child.on("close", (code, signal) => {
    if (failure !== null || code === 0) end(failure);
    else end(Object.assign(new Error(code === null ? `it was ended by ${signal}` : `it exited ${code}`), { code }));
  });
  return child;
}

/** Kills the process group `child` leads, or `child` alone when it leads none. */
function killGroup(child: ChildProcess): void {
  try {
    process.kill(-child.pid!, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function execGit(ctx: GitCtx, dir: string, args: readonly string[], maxBuffer: number): Promise<GitBytesResult> {
  const binary = ctx.gitBinary ?? "git";
  const hardening = ctx.untrustedRepo === true ? UNTRUSTED_REPO_ARGS : [];
  const timeoutMs = ctx.timeoutMs;
  return new Promise((resolve, reject) => {
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const argv = [...hardening, "-C", dir, ...args];
    const options = { encoding: "buffer" as const, maxBuffer, env: gitEnv(ctx) };
    const done = (err: Error | null, stdout: Buffer, stderr: Buffer) => {
      if (timer !== undefined) clearTimeout(timer);
      const said = stderr.toString("utf8");
      if (timedOut) {
        reject(new GitTimeoutError(describeCommand(binary, dir, args), timeoutMs!));
        return;
      }
      if (err === null) {
        resolve({ code: 0, stdout, stderr: said });
        return;
      }
      const code = (err as NodeJS.ErrnoException & { code?: unknown }).code;
      if (typeof code === "number") {
        resolve({ code, stdout, stderr: said });
        return;
      }
      if (code === "ENOENT") {
        reject(new WorkspaceError("provider-failed", `git was not found (looked for \`${binary}\`)`, null, { cause: err }));
        return;
      }
      reject(new WorkspaceError("provider-failed", `${describeCommand(binary, dir, args)} could not run: ${err.message}`, null, { cause: err }));
    };
    const ownGroup = timeoutMs !== undefined && ctx.ownGroup === true;
    const child = ownGroup ? execInOwnGroup(binary, argv, options, done) : execFile(binary, argv, options, done);
    if (timeoutMs !== undefined && child.pid !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        if (ownGroup) killGroup(child);
        else child.kill("SIGKILL");
      }, timeoutMs);
    }
  });
}

function describeCommand(binary: string, dir: string, args: readonly string[]): string {
  return [binary, "-C", dir, ...args].join(" ");
}

/** `runGit`, where any non-zero exit is a failure: `provider-failed` carrying the command and git's stderr. */
export async function gitOk(
  ctx: GitCtx,
  dir: string,
  args: readonly string[],
): Promise<string> {
  const result = await runGit(ctx, dir, args);
  if (result.code !== 0) throw gitFailed(ctx, dir, args, result);
  return result.stdout;
}

export function gitFailed(
  ctx: GitCtx,
  dir: string,
  args: readonly string[],
  result: GitResult,
): WorkspaceError {
  const said = result.stderr.trim() || result.stdout.trim() || "(no output)";
  return new WorkspaceError(
    "provider-failed",
    `${describeCommand(ctx.gitBinary ?? "git", dir, args)} failed (exit ${result.code}): ${said}`,
  );
}

/** Every `paths` entry git tracks in the clone at `ws`, in the index or in HEAD's tree, first seen first. */
export async function trackedPaths(git: GitCtx, ws: string, paths: readonly string[]): Promise<string[]> {
  const hits: string[] = [];
  const add = (out: string) => {
    for (const name of out.split("\0")) if (name !== "" && !hits.includes(name)) hits.push(name);
  };
  add(await gitOk(git, ws, ["ls-files", "-z", "--cached", "--", ...paths]));
  const head = await runGit(git, ws, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  if (head.code === 0) add(await gitOk(git, ws, ["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...paths]));
  return hits;
}

/** Why board files at `tracked` (non-empty, first seen first) cannot be refreshed in the clone at `ws`. */
export function trackedBoardFileMessage(ws: string, tracked: readonly string[]): string {
  const first = tracked[0];
  const more = tracked.length > 1 ? ` (and ${tracked.length - 1} more)` : "";
  return `${first}${more} is tracked in the card's clone, so a refreshed copy would be committed with the card's work; remove it from the card's branch (git rm --cached ${first} in ${ws}, then commit) or drop it from board_files`;
}

/** `git status` in a git workspace: every changed and untracked path, never running git in a submodule. */
export const STATUS_ARGS = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=dirty"] as const;

/** Submodule paths in the index of `ws` that hold a `.git` (a nested repository), sorted; runs only `ls-files`. */
export async function populatedSubmodules(git: GitCtx, ws: string): Promise<string[]> {
  const populated: string[] = [];
  for (const entry of (await gitOk(git, ws, ["ls-files", "--stage", "-z"])).split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0 || !entry.startsWith("160000 ")) continue;
    const p = entry.slice(tab + 1);
    if (lstatOrNull(path.join(ws, p, ".git")) !== null) populated.push(p);
  }
  return sortedPaths(populated);
}

/** Why nexus refuses to run git in a workspace (a `holder`) with populated submodules at `paths`. */
export function populatedSubmoduleMessage(ws: string, paths: readonly string[], holder: "clone" | "worktree"): string {
  return (
    `workspace ${ws} has a populated submodule at ${paths.join(", ")}; ` +
    `nexus does not run git inside a repository nested in a ${holder}, so it cannot tell whether one holds work; ` +
    `remove it, then try again`
  );
}

/** Paths in `git status --porcelain=v1 -z`; for a rename or copy, the new path. */
export function parseStatusPaths(out: string): string[] {
  const fields = out.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.length < 4) continue;
    paths.push(field.slice(3));
    if (field[0] === "R" || field[0] === "C") i++;
  }
  return paths;
}

/** Undoes git's C-style quoting of a path (`"a\tb"`), as `git clean -n` prints unusual names. */
function unquoteGitPath(p: string): string {
  if (!(p.startsWith('"') && p.endsWith('"') && p.length >= 2)) return p;
  const bytes: number[] = [];
  const body = p.slice(1, -1);
  const simple: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      continue;
    }
    const next = body[i + 1];
    if (next !== undefined && /[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else if (next !== undefined && next in simple) {
      bytes.push(simple[next]);
      i += 1;
    } else {
      bytes.push(92);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** Paths `git clean -n` would remove (`Would remove <p>`), trailing `/` dropped. */
export function parseCleanPaths(out: string): string[] {
  const paths: string[] = [];
  for (const line of out.split("\n")) {
    const m = /^Would remove (.+)$/.exec(line);
    if (m) paths.push(unquoteGitPath(m[1]).replace(/\/+$/, ""));
  }
  return paths;
}

/**
 * The full sha `rev` names, or null when it names no commit. With `exact`, `rev`
 * is a full ref name and only that ref is consulted.
 */
export async function resolveCommit(git: GitCtx, dir: string, rev: string, exact = false): Promise<string | null> {
  if (exact) {
    const shown = await runGit(git, dir, ["show-ref", "--verify", "--quiet", rev]);
    if (shown.code !== 0) return null;
  }
  const r = await runGit(git, dir, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** A full commit object name: SHA-1 (40 hex) or SHA-256 (64 hex). */
const FULL_COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** A full object name of any type, as `FULL_COMMIT`. */
const FULL_OBJECT_ID = FULL_COMMIT;

/**
 * Which commit, if any, holds the file at `rel` (relative to the top level of
 * `ws`, `/`-separated) with exactly its bytes now: the file's blob id
 * (`hash-object --no-filters`, never `-w`, so nothing is written), and HEAD
 * when `HEAD:<rel>` is that blob. Runs only read-only git; the caller has
 * already run its trust check under the same `git`.
 */
export async function headFileCommit(git: GitCtx, ws: string, rel: string): Promise<WorkspaceFileCommit> {
  const hashed = await runGit(git, ws, ["hash-object", "--no-filters", "--", rel]);
  if (hashed.code !== 0) {
    const said = hashed.stderr.trim() || hashed.stdout.trim() || `exit ${hashed.code}`;
    return { blob: null, commit: null, note: `git hash-object failed: ${said}` };
  }
  const blob = hashed.stdout.trim();
  const head = await runGit(git, ws, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (head.code !== 0) return { blob, commit: null, note: "not committed: the workspace has no commit yet" };
  const atHead = await runGit(git, ws, ["rev-parse", "--verify", "--quiet", `HEAD:${rel}`]);
  if (atHead.code !== 0) return { blob, commit: null, note: `not committed: ${rel} is not in HEAD` };
  if (atHead.stdout.trim() !== blob) return { blob, commit: null, note: `not committed: HEAD holds other content at ${rel}` };
  return { blob, commit: head.stdout.trim(), note: null };
}

/**
 * Reads blob `blob` from the repository at `dir`: its bytes, or why that
 * repository does not hold it (`does not hold blob <first 12>`, `<id> is not a
 * blob`). Runs only `cat-file`; writes nothing.
 */
export async function readBlobAt(git: GitCtx, dir: string, blob: string): Promise<{ bytes: Buffer } | { why: string }> {
  if (!FULL_OBJECT_ID.test(blob)) return { why: `${blob} is not a blob` };
  const type = await runGit(git, dir, ["cat-file", "-t", blob]);
  if (type.code !== 0) return { why: `does not hold blob ${blob.slice(0, 12)}` };
  if (type.stdout.trim() !== "blob") return { why: `${blob} is not a blob` };
  const read = await runGitBytes(git, dir, ["cat-file", "blob", blob]);
  if (read.code !== 0) return { why: `does not hold blob ${blob.slice(0, 12)}` };
  return { bytes: read.stdout };
}

/** `opts.to` of a reset, checked before anything is touched: `invalid-request` unless a full commit object name. */
export function checkResetTo(opts: ResetOptions | undefined, ws: string): string | null {
  const to = opts?.to;
  if (to === undefined) return null;
  if (typeof to !== "string" || !FULL_COMMIT.test(to)) {
    throw new WorkspaceError(
      "invalid-request",
      `workspace ${ws} cannot be reset to ${JSON.stringify(to)}: a reset target must be a full commit object name`,
      ws,
    );
  }
  return to;
}

/** `to` as a commit in `ws`, or `provider-failed` when it no longer names one. */
export async function resolveResetTo(git: GitCtx, ws: string, to: string): Promise<string> {
  const sha = await resolveCommit(git, ws, to);
  if (sha === null) {
    throw new WorkspaceError("provider-failed", `workspace ${ws} cannot be reset to ${to}: it no longer names a commit there`, ws);
  }
  return sha;
}

/** `git log <target>..<tip>`, newest first; [] when `tip` is null. */
export async function commitsSince(git: GitCtx, ws: string, target: string, tip: string | null): Promise<DroppedCommit[]> {
  if (tip === null) return [];
  return parseLog(await gitOk(git, ws, ["log", "-z", "--format=%H%x1f%s", `${target}..${tip}`]));
}

/** The commits reachable from `since` and from none of `exclude` (`git log <since> --not <exclude…>`), newest first. */
export async function commitsNotIn(git: GitCtx, ws: string, since: string, exclude: readonly string[]): Promise<DroppedCommit[]> {
  return parseLog(await gitOk(git, ws, ["log", "-z", "--format=%H%x1f%s", since, "--not", ...exclude, "--"]));
}

/** `git log -z --format=%H%x1f%s` output as commits, in git's order. */
function parseLog(out: string): DroppedCommit[] {
  const commits: DroppedCommit[] = [];
  for (const entry of out.split("\0")) {
    const line = entry.replace(/^\n/, "");
    if (line === "") continue;
    const sep = line.indexOf("\x1f");
    commits.push(sep < 0 ? { commit: line, subject: "" } : { commit: line.slice(0, sep), subject: line.slice(sep + 1) });
  }
  return commits;
}

/**
 * Where a git-clone holds the tip of its `start_point` that `startPointTip`
 * fetched, so a reset to it finds the commit in the clone. Under
 * `refs/remotes/`, so the teardown counts what it reaches as pushed.
 */
export const START_POINT_REF = "refs/remotes/nexus-transit/start-point";

/** `opts.since` of `startPointTip`, checked before anything is touched: `invalid-request` unless a full commit object name. */
export function checkSince(opts: { since?: string } | undefined, ws: string): string | null {
  const since = opts?.since;
  if (since === undefined) return null;
  if (typeof since !== "string" || !FULL_COMMIT.test(since)) {
    throw new WorkspaceError("invalid-request", `workspace ${ws} cannot count commits since ${JSON.stringify(since)}: it must be a full commit object name`, ws);
  }
  return since;
}

/** `opts.asBase` of a reset, checked before anything is touched: `invalid-request` without `to`. */
export function checkAsBase(opts: ResetOptions | undefined, ws: string): boolean {
  if (opts?.asBase !== true) return false;
  if (opts.to === undefined) {
    throw new WorkspaceError("invalid-request", `workspace ${ws} cannot make a new base without a reset target`, ws);
  }
  return true;
}

// ── Entry snapshots: the uncommitted paths a card entered a stage with ───────

/**
 * Where entry snapshots live: per worktree, so a `git-worktree` snapshot stays
 * out of the source repository's shared refs and goes with the worktree.
 */
export const SNAPSHOT_REF_PREFIX = "refs/worktree/transit/entry/";

/** The identity an entry snapshot's commits carry: a clone has none of its own, and the hardened context reads no global config. */
export const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: "nexus transit",
  GIT_AUTHOR_EMAIL: "transit@nexus.invalid",
  GIT_COMMITTER_NAME: "nexus transit",
  GIT_COMMITTER_EMAIL: "transit@nexus.invalid",
} as const;

/**
 * The ref segment for a run's address: the address itself when
 * `git check-ref-format` accepts it as one segment, else `x` and its UTF-8
 * bytes in hex.
 */
async function snapshotAddressSegment(git: GitCtx, dir: string, address: string): Promise<string> {
  if (address !== "" && !address.includes("/")) {
    const checked = await runGit(git, dir, ["check-ref-format", `x/${address}`]);
    if (checked.code === 0) return address;
  }
  return `x${Buffer.from(address, "utf8").toString("hex")}`;
}

/** `refs/worktree/transit/entry/<cardId>/<visit>/<segment>/<id>`. */
function snapshotRefName(cardId: string, visit: number, segment: string, id: string): string {
  return `${SNAPSHOT_REF_PREFIX}${cardId}/${visit}/${segment}/${id}`;
}

/**
 * Runs `fn` with a git context whose index is a private copy of the
 * repository's own (in a temporary directory outside the workspace, removed
 * afterwards), so nothing `fn` stages touches the real index.
 */
async function withIndexCopy<T>(git: GitCtx, ws: string, fn: (indexed: GitCtx) => Promise<T>): Promise<T> {
  const real = path.resolve(ws, (await gitOk(git, ws, ["rev-parse", "--git-path", "index"])).trim());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-index-"));
  const copy = path.join(dir, "index");
  try {
    if (lstatOrNull(real) !== null) fs.copyFileSync(real, copy);
    return await fn({ ...git, indexFile: copy });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The tree of the working tree as `git status` sees it (tracked and untracked
 * paths, ignored ones left out), staged in `indexed`'s private index. Paths in
 * `leaveOut` (untracked paths, relative, `/`-separated) are taken out of that
 * index again before the tree is written.
 */
async function workingTree(indexed: GitCtx, ws: string, leaveOut: readonly string[] = []): Promise<string> {
  await gitOk(indexed, ws, ["add", "-A", "--", "."]);
  // update-index takes paths literally, never as pathspecs.
  for (let i = 0; i < leaveOut.length; i += 500) {
    await gitOk(indexed, ws, ["update-index", "--force-remove", "--", ...leaveOut.slice(i, i + 500)]);
  }
  return (await gitOk(indexed, ws, ["write-tree"])).trim();
}

/** One line for a git failure kept on an event: whitespace runs and line breaks folded. */
export function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, "; ").trim();
}

/** The index's unmerged paths in `ws`, sorted; runs only `ls-files`. */
export async function unmergedPaths(git: GitCtx, ws: string): Promise<string[]> {
  return sortedPaths(
    (await gitOk(git, ws, ["ls-files", "--unmerged", "-z"]))
      .split("\0")
      .map((entry) => entry.slice(entry.indexOf("\t") + 1))
      .filter((p) => p !== ""),
  );
}

/**
 * Saves the working tree and index of `ws` as a pair of commits, held by no
 * ref: `I` (tree: the index; parent: HEAD) and `W` (tree: the working tree,
 * ignored paths and `leaveOut` left out; parents: HEAD, `I`), made in a
 * private copy of the index under `SNAPSHOT_IDENTITY`. Returns `W`'s id. Never
 * changes the working tree, the real index or HEAD. Throws, with a one-line
 * message, for an index with unmerged paths or a git failure. The caller has
 * already run its trust check under the same `git`.
 */
export async function saveWorkingTreePair(
  git: GitCtx,
  ws: string,
  opts: { subject: string; leaveOut?: readonly string[] },
): Promise<string> {
  const unmerged = await unmergedPaths(git, ws);
  if (unmerged.length > 0) {
    const shown = unmerged.slice(0, 5).join(", ") + (unmerged.length > 5 ? ", …" : "");
    throw new WorkspaceError("provider-failed", `the index has unmerged paths: ${shown}`, ws);
  }
  const head = (await gitOk(git, ws, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  const signed: GitCtx = { ...git, env: { ...(git.env ?? process.env), ...SNAPSHOT_IDENTITY } };
  return withIndexCopy(signed, ws, async (indexed) => {
    const indexTree = (await gitOk(indexed, ws, ["write-tree"])).trim();
    const index = (
      await gitOk(indexed, ws, ["commit-tree", "--no-gpg-sign", "-p", head, "-m", "nexus transit: index at entry", indexTree])
    ).trim();
    const tree = await workingTree(indexed, ws, opts.leaveOut ?? []);
    return (await gitOk(indexed, ws, ["commit-tree", "--no-gpg-sign", "-p", head, "-p", index, "-m", opts.subject, tree])).trim();
  });
}

/**
 * Saves the working tree and index of `ws` as an entry snapshot
 * (`saveWorkingTreePair`), held by a new ref
 * `snapshotRefName(cardId, visit, <segment of address>, W)` with a reflog
 * (a `git gc` run from the source checkout keeps a linked worktree's
 * per-worktree refs only through their reflogs). Never changes the working
 * tree, the real index or HEAD. Throws, with a one-line message, when it
 * cannot: an index with unmerged paths, or a git failure. The caller has
 * already run its trust check under the same `git`.
 */
async function saveEntrySnapshot(
  git: GitCtx,
  ws: string,
  keep: { cardId: string; address: string; visit: number },
): Promise<WorkspaceSnapshot> {
  const subject = `nexus transit: card ${keep.cardId} entered ${keep.address} (visit ${keep.visit}) with uncommitted paths`;
  const id = await saveWorkingTreePair(git, ws, { subject });
  const signed: GitCtx = { ...git, env: { ...(git.env ?? process.env), ...SNAPSHOT_IDENTITY } };
  const ref = snapshotRefName(keep.cardId, keep.visit, await snapshotAddressSegment(git, ws, keep.address), id);
  await gitOk(signed, ws, ["update-ref", "--create-reflog", "-m", "nexus transit: entry snapshot", ref, id, ""]);
  return { id, ref };
}

/** A name `restore.ref` may take: under `SNAPSHOT_REF_PREFIX`, with no empty, `.`-led or `..` segment and no control or special character. */
function snapshotRefShaped(ref: string): boolean {
  if (!ref.startsWith(SNAPSHOT_REF_PREFIX) || ref.length === SNAPSHOT_REF_PREFIX.length) return false;

  if (/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|\/$|\.lock$|\.$/.test(ref)) return false;
  return ref.split("/").every((seg) => seg !== "" && !seg.startsWith("."));
}

/**
 * `opts.restore` of a reset, checked before anything is touched: null when
 * absent; `invalid-request` when given without `to`, with an id that is not
 * a full object name, or with a ref outside `SNAPSHOT_REF_PREFIX`.
 */
export function checkRestore(opts: ResetOptions | undefined, ws: string): WorkspaceSnapshot | null {
  const restore = opts?.restore;
  if (restore === undefined) return null;
  if (opts?.to === undefined) {
    throw new WorkspaceError("invalid-request", `workspace ${ws} cannot restore saved uncommitted paths without a reset target`, ws);
  }
  if (restore === null || typeof restore !== "object" || typeof restore.id !== "string" || !FULL_COMMIT.test(restore.id)) {
    throw new WorkspaceError(
      "invalid-request",
      `workspace ${ws} cannot restore ${JSON.stringify(restore?.id)}: a saved entry point must be named by a full commit object name`,
      ws,
    );
  }
  if (typeof restore.ref !== "string" || !snapshotRefShaped(restore.ref)) {
    throw new WorkspaceError(
      "invalid-request",
      `workspace ${ws} cannot restore from ${JSON.stringify(restore.ref)}: saved entry points live under ${SNAPSHOT_REF_PREFIX}`,
      ws,
    );
  }
  return { id: restore.id, ref: restore.ref };
}

function snapshotGone(ws: string, ref: string, why: string): WorkspaceError {
  return new WorkspaceError("snapshot-gone", `workspace ${ws} no longer holds the uncommitted paths saved at ${ref} (${why}); it was not reset`, ws, {
    detail: why,
  });
}

/**
 * Whether `ws` still holds `restore` as an entry snapshot of `to` (a full
 * commit name): the exact ref exists and names `restore.id`, whose first
 * parent is `to` and which has a second parent. Else `snapshot-gone`. Runs
 * only read-only git.
 */
export async function verifySnapshot(git: GitCtx, ws: string, restore: WorkspaceSnapshot, to: string): Promise<void> {
  const shown = await runGit(git, ws, ["show-ref", "--verify", restore.ref]);
  if (shown.code !== 0) throw snapshotGone(ws, restore.ref, "the ref is gone");
  const named = shown.stdout.trim().split(" ")[0] ?? "";
  if (named !== restore.id) throw snapshotGone(ws, restore.ref, `the ref names ${named.slice(0, 12)}, not ${restore.id.slice(0, 12)}`);
  const listed = await runGit(git, ws, ["rev-list", "--no-walk", "--parents", restore.id]);
  const [self, first, second] = listed.code === 0 ? listed.stdout.trim().split(" ") : [];
  if (self !== restore.id || first !== to || second === undefined) {
    throw snapshotGone(ws, restore.ref, `it is not a saved entry point of ${to.slice(0, 12)}`);
  }
}

/**
 * Of a reset's `status` and `clean` paths, those the reset and the restore
 * of `restore` would change: a path stays only when the working tree's
 * content there differs from the snapshot's; a `git clean -n` directory stays
 * when some path under it differs, or when it holds no file of the snapshot.
 * Writes only unreferenced objects.
 */
export async function restoreDiscards(
  git: GitCtx,
  ws: string,
  restore: WorkspaceSnapshot,
  statusPaths: readonly string[],
  cleanPaths: readonly string[],
): Promise<string[]> {
  const now = await withIndexCopy(git, ws, (indexed) => workingTree(indexed, ws));
  const changed = new Set(
    (await gitOk(git, ws, ["diff-tree", "-r", "--name-only", "-z", "--no-renames", `${restore.id}^{tree}`, now]))
      .split("\0")
      .filter((p) => p !== ""),
  );
  const saved = (await gitOk(git, ws, ["ls-tree", "-r", "--name-only", "-z", restore.id])).split("\0").filter((p) => p !== "");
  const under = (dir: string, p: string) => p === dir || p.startsWith(`${dir}/`);
  const kept = statusPaths.filter((p) => changed.has(p));
  for (const p of cleanPaths) {
    if ([...changed].some((c) => under(p, c)) || !saved.some((f) => under(p, f))) kept.push(p);
  }
  return sortedPaths(kept);
}

/**
 * After a reset to `to` (HEAD at `to`, a clean tree but for ignored files),
 * makes the working tree the snapshot's and the index its `I`'s: one-way
 * `read-tree --reset -u` writes, deletes and overwrites (an ignored file in
 * the way included), then `read-tree` of `I` sets the index alone, and a
 * refresh makes `git status` read it as it was. A failure names the ref,
 * which stays.
 */
export async function restoreSnapshot(git: GitCtx, ws: string, restore: WorkspaceSnapshot, to: string): Promise<void> {
  try {
    await gitOk(git, ws, ["read-tree", "--reset", "-u", restore.id]);
    await gitOk(git, ws, ["read-tree", `${restore.id}^2`]);
    const refreshed = await runGit(git, ws, ["update-index", "-q", "--refresh"]);
    if (refreshed.code > 1) throw gitFailed(git, ws, ["update-index", "-q", "--refresh"], refreshed);
  } catch (err) {
    const said = errorMessage(err);
    throw new WorkspaceError(
      "provider-failed",
      `workspace ${ws} was reset to ${to}, but the uncommitted paths saved at ${restore.ref} could not be put back: ${oneLine(said)}; ${restore.ref} still holds them`,
      ws,
      { cause: err },
    );
  }
}

const DEFAULT_BRANCH_PREFIX = "transit/";
export const DEFAULT_START_POINT = "HEAD";

/** The source checkout and layout a git provider's config names; every path is a real path. */
interface GitSource {
  /** Top level of the checkout. */
  checkout: string;
  /** The git common directory. */
  commonDir: string;
  /** The directory the workspaces and `.nexus-transit` live in. */
  base: string;
  branchPrefix: string;
  startPoint: string;
}

/**
 * Reads the config keys both git providers share (`repo`, `base`,
 * `branch_prefix`, `start_point`): finds the checkout, expands the base
 * template and refuses a base inside the checkout, its git common directory or
 * the project directory, and checks the branch prefix and start point. Every
 * message names `kind`; `noun` is what must live outside the checkout
 * (`worktrees`, `clones`). Runs git read-only; writes nothing.
 */
export async function resolveGitSource(
  kind: "git-worktree" | "git-clone",
  cfg: Readonly<Record<string, string | undefined>>,
  ctx: WorkspaceContext,
  layout: {
    defaultBase: string;
    noun: string;
    /**
     * True when `start_point` names something on origin rather than in the
     * checkout (`git-clone` with `fetch: true`): it is not resolved in the
     * checkout, and only a leading `-` is refused here.
     */
    startPointOnOrigin?: boolean;
  },
): Promise<GitSource> {
  const git: GitCtx = { env: ctx.env, gitBinary: ctx.gitBinary };
  const projectDir = realPathOf(ctx.projectDir);

  const repoDir = path.resolve(projectDir, cfg.repo ?? ".");
  const top = await runGit(git, repoDir, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || top.stdout.trim() === "") {
    throw new WorkspaceError(
      "invalid-config",
      `${kind} config key "repo": ${repoDir} is not inside a git working tree (${top.stderr.trim() || "no top level"})`,
      repoDir,
    );
  }
  const checkout = realPathOf(top.stdout.trim());
  const commonDir = realPathOf(
    (await gitOk(git, checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim(),
  );

  const template = cfg.base ?? layout.defaultBase;
  const unknownToken = /<[^<>]*>/.exec(template.replace(/<parent>|<repo-name>/g, ""));
  if (unknownToken) {
    throw new WorkspaceError(
      "invalid-config",
      `${kind} config key "base" uses ${unknownToken[0]}; the only tokens are <parent> and <repo-name>`,
    );
  }
  const expanded = template.replace(/<parent>/g, path.dirname(checkout)).replace(/<repo-name>/g, path.basename(checkout));
  const base = realPathOf(path.resolve(projectDir, expanded));
  for (const [what, dir] of [
    ["the checkout", checkout],
    ["the git common directory", commonDir],
    ["the project directory", projectDir],
  ] as const) {
    if (isInside(base, dir)) {
      throw new WorkspaceError(
        "inside-checkout",
        `${kind} base ${base} is inside ${what} ${dir}${dir === checkout ? "" : ` (checkout ${checkout})`}; ${layout.noun} must live outside it`,
        base,
      );
    }
  }

  const branchPrefix = cfg.branch_prefix ?? DEFAULT_BRANCH_PREFIX;
  const refCheck = await runGit(git, checkout, ["check-ref-format", "--branch", `${branchPrefix}x`]);
  if (refCheck.code !== 0) {
    throw new WorkspaceError(
      "invalid-config",
      `${kind} config key "branch_prefix": ${JSON.stringify(branchPrefix)} does not make a valid branch name`,
    );
  }

  const startPoint = cfg.start_point ?? DEFAULT_START_POINT;
  if (layout.startPointOnOrigin === true) {
    if (startPoint.startsWith("-")) {
      throw new WorkspaceError("invalid-config", `${kind} config key "start_point": ${JSON.stringify(startPoint)} must not start with "-"`);
    }
  } else if (startPoint.startsWith("-") || (await resolveCommit(git, checkout, startPoint)) === null) {
    throw new WorkspaceError(
      "invalid-config",
      `${kind} config key "start_point": ${JSON.stringify(startPoint)} does not name a commit in ${checkout}`,
    );
  }

  return { checkout, commonDir, base, branchPrefix, startPoint };
}

/**
 * HEAD and the changed paths of the work tree at `ws`, with a snapshot of them when
 * `opts.keep` asks for one. With `untrusted`, only `rev-parse` runs there.
 */
export async function readEntryPoint(
  git: GitCtx,
  ws: string,
  cardId: string,
  untrusted: string | null,
  opts: EntryPointOptions | undefined,
): Promise<WorkspaceEntryPoint> {
  const commit = (await gitOk(git, ws, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (untrusted !== null) return { commit, dirty: null, untrusted, snapshot: null, snapshotError: null };
  const dirty = sortedPaths(parseStatusPaths(await gitOk(git, ws, STATUS_ARGS)));
  let snapshot: WorkspaceSnapshot | null = null;
  let snapshotError: string | null = null;
  if (opts?.keep !== undefined && dirty.length > 0) {
    try {
      snapshot = await saveEntrySnapshot(git, ws, { cardId, address: opts.keep.address, visit: opts.keep.visit });
    } catch (err) {
      snapshotError = oneLine(errorMessage(err));
    }
  }
  return { commit, dirty, untrusted: null, snapshot, snapshotError };
}

/**
 * Puts the work tree at `ws` on `branch` at `resetTo`, then the snapshot's files back.
 * Ignored files go too, unless the caller named the target (`to`).
 */
export async function resetWorkTree(
  git: GitCtx,
  ws: string,
  branch: string,
  opts: { to: string | null; resetTo: string; restore: WorkspaceSnapshot | null },
): Promise<void> {
  const { to, resetTo, restore } = opts;
  await gitOk(git, ws, ["reset", "--hard", "--quiet"]);
  await gitOk(git, ws, ["clean", to === null ? "-ffdxq" : "-ffdq"]);
  await gitOk(git, ws, ["checkout", "--quiet", "-B", branch, resetTo]);
  if (restore !== null) await restoreSnapshot(git, ws, restore, resetTo);
}
