// The `git-clone` provider: a self-contained clone of the source repository per
// card at `<base>/<cardId>`, its `.git` a real directory inside it, on a branch
// of its own, `<branch_prefix><cardId>`. The base is a sibling of the checkout by
// default, `<parent>/<repo-name>-clones`. A clone never borrows objects through
// alternates, so it stays whole when the source is gone, and a capsule given it
// as its workdir can run git without reaching outside it. The provider never
// changes the source checkout's HEAD, index, working tree or config. Its one
// write there is a teardown asked to keep the card's branch (`keepBranch`): a
// fetch of that branch, as a new ref or a fast-forward of `refs/heads/<branch>`,
// never forced, never deleted.
//
// It contacts the clone's `origin` URL only with `fetch: true`, and only while
// it makes a clone: a new one fetches `start_point`'s branch from origin into
// the staging directory and starts from the fetched commit, so it begins at
// what merged on origin rather than at what the checkout last saw; a missing
// one fetches its recorded base back when the checkout lacks it. That fetch is
// plain host git (the user's own config and credentials) run in the staging
// directory, never in the checkout and never in a clone a capsule has had. A
// fetch that fails throws `fetch-failed`, naming its cause when git's words
// show one, and leaves nothing behind.
//
// `startPointTip` (a rerun from main, a restart, and `rebase_on_start` before a
// run) and the teardown merge check read `start_point`'s tip now. With
// `fetch: true` that goes through a second bare relay the provider owns,
// `<base>/.nexus-transit/fetch.git`: plain host git, with the user's own git
// config and credentials (credential helper, `url.*.insteadOf`, `http.*`,
// `core.sshCommand`), fetches origin's branch into it as
// `refs/nexus-transit/start/<cardId>`, from the URL given on the command line;
// then the hardened context fetches that ref from the relay's path into the
// clone. So whatever `git fetch <url>` does in a terminal works here, and the
// user's credentials never meet a repository a capsule can write. The relay
// holds no URL, and once a fetch is done no ref. A refused fetch from origin
// names its cause (`describeFetchFailure`): no credentials, credential
// refused, wrong scope or no access. `rebase` moves the card's work onto that
// tip.
//
// `fetch: every_run` makes such a clone on every provision, not just the first:
// a new clone of `start_point` fetched from origin replaces the one there, so
// each run of the stage starts at origin's tip with nothing a previous run left.
// The old clone goes only once the new one is whole; a failed fetch keeps it.
//
// With `push: stage` the card's work lives on origin too. `push` sends the
// card's branch there through a bare relay repository the provider owns,
// `<base>/.nexus-transit/push.git`: plain host git fetches the branch from the
// clone into the relay (as `keepBranch` fetches into the checkout, right after
// `checkClone`), then pushes it from the relay with the user's own config and
// credentials, to the provider's URL, never one read from the clone. A clone
// that is made where none is (`absent`, `missing`) looks the card's branch up
// on origin first and, when origin has it, starts there. `commitFiles` commits
// a run's deliverables on the card's branch before the push.
//
// A clone whose commits no remote-tracking ref reaches may still hold nothing
// new: teardown asks the trunk (`start_point`'s tip, fetched as `startPointTip`
// fetches it) whether merging each such ref into it would change anything, so
// work merged by a squash, a rebase or a merge commit lets the clone go.
// `ignore_untracked` names untracked files that never keep a clone.
//
// `shelve` gives a parked card's clone back without losing its work: every ref,
// HEAD and the uncommitted working tree and index go into a second bare
// repository the provider owns, `<base>/.nexus-transit/shelf.git` (fed as the
// push relay is), its record beside it in `.nexus-transit/shelf/<cardId>.json`,
// and the clone is removed. Provisioning a shelved clone builds it again at the
// same path from the shelf alone.
//
// A capsule can write all of its clone, `.git` included, and nexus runs git
// there on the host. So every command in an existing clone goes through the
// hardened `clone` context, and a reset or teardown first refuses a clone whose
// config could make git run a command (`checkClone`). Only the source checkout
// and the staging directory, which no capsule has seen yet, get plain git.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { commitConforms, withTrailer, type GitPerson, type ResolvedCommitIdentity } from "../commitIdentity.js";

import { foreignMessage, notProvisioned, WorkspaceError } from "./errors.js";
import {
  describeFetchFailure,
  gitFailed,
  gitOk,
  parseCleanPaths,
  parseStatusPaths,
  populatedSubmoduleMessage,
  populatedSubmodules,
  checkAsBase,
  checkResetTo,
  checkRestore,
  checkSince,
  commitsNotIn,
  commitsSince,
  headFileCommit,
  readBlobAt,
  resolveCommit,
  resolveGitSource,
  resolveResetTo,
  oneLine,
  GitTimeoutError,
  redactUrl,
  restoreDiscards,
  restoreSnapshot,
  runGit,
  saveWorkingTreePair,
  SNAPSHOT_IDENTITY,
  SNAPSHOT_REF_PREFIX,
  unmergedPaths,
  START_POINT_REF,
  STATUS_ARGS,
  trackedBoardFileMessage,
  trackedPaths,
  verifySnapshot,
  type GitCtx,
  type GitResult,
  readEntryPoint,
  resetWorkTree,
} from "./git.js";
import { refreshBoardFilesIn } from "./boardFiles.js";
import { checkHandle, checkRequest, lstatOrNull, readConfigStrings, realPathOf, sortedPaths } from "./paths.js";
import { deleteRecord, readRecord, recordDir, recordMismatch, writeRecord, type WorkspaceRecord } from "./records.js";
import { withWorkspaceLock } from "./serialize.js";
import type {
  BoardFileCopy,
  BoardFilesResult,
  DroppedCommit,
  EntryPointOptions,
  KeptBranch,
  ProvisionOptions,
  PushOptions,
  RebaseOptions,
  RebasedCommit,
  CommitIdentityResult,
  WorkspaceCommitResult,
  TrackingRefMove,
  WorkspaceRebaseResult,
  WorkspacePushResult,
  ProvisionResult,
  ResetOptions,
  ResetResult,
  ShelveResult,
  WorkRefusal,
  StartPointTip,
  TeardownMerged,
  TeardownOptions,
  TeardownResult,
  WorkspaceContext,
  WorkspaceBlobRead,
  WorkspaceDescription,
  WorkspaceEntryPoint,
  WorkspaceFileCommit,
  WorkspaceHandle,
  WorkspaceProvider,
  WorkspaceRequest,
  WorkspaceShelf,
  WorkspaceSnapshot,
} from "./types.js";
import { errorMessage } from "../../util.js";

const CONFIG_KEYS = ["repo", "base", "branch_prefix", "start_point", "origin", "depth", "fetch", "push", "ignore_untracked"] as const;
const DEFAULT_BASE = "<parent>/<repo-name>-clones";
const DIRTY_LIST_LIMIT = 5;
const IDENTITY_KEYS = ["user.name", "user.email"] as const;

/** How long one git command that contacts origin may take (`fetch: true`), unless `WorkspaceContext.fetchTimeoutMs` says otherwise. */
export const DEFAULT_FETCH_TIMEOUT_MS = 300_000;

/** What `git fetch` from origin always passes: no tags, no submodules, no FETCH_HEAD. */
const FETCH_ARGS = ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head"] as const;

const ORIGIN_HEAD = "refs/remotes/origin/HEAD";

/** The bare relay a push goes through, under the record directory: no capsule ever has it. */
const PUSH_RELAY = "push.git";

/** Where the relay holds a card's branch while it pushes it: `<prefix><cardId>`, deleted after each push. */
const PUSH_RELAY_REF_PREFIX = "refs/nexus-transit/push/";

/** The bare relay a `fetch: true` start-point fetch goes through, under the record directory: no capsule ever has it. */
const FETCH_RELAY = "fetch.git";

/** Where the fetch relay holds origin's start point for one card while it is fetched into the clone: `<prefix><cardId>`, deleted after each fetch. */
export const FETCH_RELAY_REF_PREFIX = "refs/nexus-transit/start/";

/** The message of the temporary commit `rebase` carries uncommitted changes across in; undone once the rebase is done. */
export const REBASE_CARRY_MESSAGE = "nexus transit: uncommitted changes carried across the rebase";

/** Command-line config every `git rebase` in a clone runs under, outranking anything the clone could set. */
const REBASE_CONFIG = [
  "-c",
  "gc.auto=0",
  "-c",
  "rerere.enabled=false",
  "-c",
  "rebase.autoStash=false",
  "-c",
  "rebase.updateRefs=false",
  "-c",
  "commit.gpgsign=false",
] as const;

/** The bare repository a parked card's work is shelved in, under the record directory: no capsule ever has it. */
const SHELF_STORE = "shelf.git";

/** The directory under the record directory holding one shelf record per shelved card, `<cardId>.json`. */
const SHELF_RECORDS = "shelf";

/** Where the shelf keeps a card's refs: `<prefix><cardId>/refs/…`, `…/HEAD`, and `…/snapshot` for the uncommitted work. */
export const SHELF_REF_PREFIX = "refs/nexus-transit/shelf/";

/** The ref a clone briefly holds its uncommitted work's snapshot under while it is shelved, and a rebuilt clone while it is restored. */
const SHELF_SNAPSHOT_REF = "refs/nexus-transit/shelve";

/** The ref a rebuilt clone briefly holds its shelved HEAD under, so a detached HEAD's objects come with the fetch. */
const SHELF_HEAD_REF = "refs/nexus-transit/shelved-head";

/**
 * What the shelf keeps about a card besides its refs (`shelf/<cardId>.json`):
 * the clone's record verbatim, HEAD's id and the ref it named (null when
 * detached) and whether that was the card's branch, the uncommitted work's
 * snapshot id (null when nothing was uncommitted), every saved ref and its id,
 * the symbolic refs, whether the clone was shallow, and when it was shelved.
 */
interface ShelfRecord {
  version: 1;
  cardId: string;
  record: WorkspaceRecord;
  head: string;
  headRef: string | null;
  onCardBranch: boolean;
  snapshot: string | null;
  refs: Record<string, string>;
  symrefs: Record<string, string>;
  shallow: boolean;
  shelvedAt: number;
}

/** A present clone's work as `workState` reads it, for a shelf or a pack. */
interface CloneWork {
  branch: string;
  head: string;
  headRef: string | null;
  tip: string | null;
  changed: string[];
  snapshot: string | null;
  refs: Record<string, string>;
  symrefs: Record<string, string>;
  shallow: boolean;
}

/** The refs a shelf or pack holds for saved work under `prefix`, with their ids: each ref, HEAD, and the snapshot when there is one. */
function savedRefs(prefix: string, work: { refs: Record<string, string>; head: string; snapshot: string | null }): Array<[string, string]> {
  return [
    ...Object.entries(work.refs).map(([ref, id]): [string, string] => [`${prefix}/${ref}`, id]),
    [`${prefix}/HEAD`, work.head],
    ...(work.snapshot === null ? [] : [[`${prefix}/snapshot`, work.snapshot] as [string, string]]),
  ];
}

/**
 * Null when the repository at `store` holds every `expected` ref at its id
 * (and, with `exact`, no other ref under `prefix`), else the first problem.
 */
async function refsProblem(git: GitCtx, store: string, prefix: string, expected: ReadonlyArray<[string, string]>, exact: boolean): Promise<string | null> {
  const held = new Map<string, string>();
  for (const line of (await gitOk(git, store, ["for-each-ref", "--format=%(refname)%00%(objectname)", prefix])).split("\n")) {
    const [ref, id] = line.split("\0");
    if (ref !== undefined && ref !== "" && id !== undefined) held.set(ref, id);
  }
  for (const [ref, id] of expected) {
    if (held.get(ref) !== id) return `${store} holds ${held.get(ref) ?? "nothing"} at ${ref}, not ${id}`;
  }
  if (exact) {
    const listed = new Set(expected.map(([ref]) => ref));
    const extra = [...held.keys()].filter((ref) => !listed.has(ref)).sort(byName);
    if (extra.length > 0) return `${store} holds ${extra[0]}, which the record does not list`;
  }
  return null;
}

/** The part of a pack record its clone's workspace record gives: who made it and when, and where it started; no path or URL. */
function packedOrigin(
  record: WorkspaceRecord,
  branch: string,
): Pick<PackRecord, "provisionedBy" | "provisionedAt" | "branch" | "baseCommit" | "startPoint" | "depth"> {
  const depth = record.detail.depth === undefined ? null : Number(record.detail.depth);
  return {
    provisionedBy: record.provisionedBy,
    provisionedAt: record.provisionedAt,
    branch,
    baseCommit: record.detail.baseCommit ?? "",
    startPoint: record.detail.startPoint ?? "",
    depth: depth !== null && Number.isSafeInteger(depth) && depth > 0 ? depth : null,
  };
}

/** Writes `value` as JSON to `file` (0600) through a temporary file and a rename. */
function writeJsonFile(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * The pack record `work/<cardId>.json` beside a backup's bare repository
 * `work/<cardId>.git`: what the shelf would keep of the card's clone, with no
 * path, repository or URL of the host it came from. The bare repository holds
 * the refs as the shelf does: `refs/nexus-transit/shelf/<cardId>/refs/*`,
 * `…/HEAD`, and `…/snapshot` for the uncommitted work.
 */
export interface PackRecord {
  version: 1;
  cardId: string;
  /** The stage or track address whose provider made the clone, as the backup names it. */
  address: string;
  provisionedBy: string;
  provisionedAt: number;
  branch: string;
  baseCommit: string;
  startPoint: string;
  /** Commits in a shallow clone; null for a full clone. */
  depth: number | null;
  head: string;
  headRef: string | null;
  onCardBranch: boolean;
  snapshot: string | null;
  refs: Record<string, string>;
  symrefs: Record<string, string>;
  shallow: boolean;
  /** Epoch ms the work was packed. */
  savedAt: number;
  /** Whether it was packed from the clone on disk or from the shelf. */
  from: "present" | "shelved";
}

/** What `packWork` wrote: the bare repository and its pack record (absolute paths), and how many refs it holds. */
export interface PackResult {
  cardId: string;
  repo: string;
  recordFile: string;
  record: PackRecord;
  /** Refs saved: the clone's refs, HEAD and the snapshot when there is one. */
  saved: number;
}

/** What `receiveWork` did: the card's work is in this host's shelf, under `shelf.name`. */
export interface ReceiveResult {
  cardId: string;
  path: string;
  shelf: WorkspaceShelf;
  saved: number;
}

/** The pack record at `file`, checked; one that is missing or not a version 1 record for `cardId` throws `provider-failed`. */
export function readPackRecord(file: string, cardId: string): PackRecord {
  const bad = (what: string) => new WorkspaceError("provider-failed", `pack record ${file} ${what}`, file);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw bad(`cannot be read: ${errorMessage(err)}`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw bad("is not a JSON object");
  const r = raw as Record<string, unknown>;
  const isMap = (v: unknown): v is Record<string, string> =>
    v !== null && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string" && FULL_OBJECT.test(x));
  const isSymrefs = (v: unknown): v is Record<string, string> =>
    v !== null && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");
  if (r.version !== 1) throw bad(`has version ${JSON.stringify(r.version)}; this build reads version 1`);
  if (r.cardId !== cardId) throw bad(`names card ${JSON.stringify(r.cardId)}, not ${cardId}`);
  for (const key of ["address", "provisionedBy", "branch", "baseCommit", "startPoint"] as const) {
    if (typeof r[key] !== "string" || r[key] === "") throw bad(`has no "${key}"`);
  }
  if (typeof r.head !== "string" || !FULL_OBJECT.test(r.head)) throw bad(`has no "head"`);
  if (!(r.headRef === null || (typeof r.headRef === "string" && r.headRef.startsWith("refs/")))) throw bad(`has no "headRef"`);
  if (!(r.snapshot === null || (typeof r.snapshot === "string" && FULL_OBJECT.test(r.snapshot)))) throw bad(`has no "snapshot"`);
  if (!isMap(r.refs) || !isSymrefs(r.symrefs)) throw bad(`has no "refs" or "symrefs" map`);
  if (Object.keys(r.refs).some((ref) => !ref.startsWith("refs/"))) throw bad(`names a ref outside refs/`);
  if (!(r.depth === null || (typeof r.depth === "number" && Number.isSafeInteger(r.depth) && r.depth > 0))) throw bad(`has no "depth"`);
  if (typeof r.provisionedAt !== "number" || typeof r.savedAt !== "number" || typeof r.shallow !== "boolean" || typeof r.onCardBranch !== "boolean") {
    throw bad("is incomplete");
  }
  if (r.from !== "present" && r.from !== "shelved") throw bad(`has no "from"`);
  return {
    version: 1,
    cardId,
    address: r.address as string,
    provisionedBy: r.provisionedBy as string,
    provisionedAt: r.provisionedAt,
    branch: r.branch as string,
    baseCommit: r.baseCommit as string,
    startPoint: r.startPoint as string,
    depth: r.depth,
    head: r.head,
    headRef: r.headRef,
    onCardBranch: r.onCardBranch,
    snapshot: r.snapshot,
    refs: { ...r.refs },
    symrefs: { ...r.symrefs },
    shallow: r.shallow,
    savedAt: r.savedAt,
    from: r.from,
  };
}

/** A ref the unpushed check counted: its name as messages give it, its full name, its tip (null for the stash) and how many commits. */
interface Unpushed {
  ref: string;
  full: string;
  sha: string | null;
  count: number;
}

/** The identity `commitFiles` commits under when the clone sets none. */
const FALLBACK_IDENTITY = { name: "nexus transit", email: "transit@nexus.invalid" } as const;

/** A full object name: SHA-1 or SHA-256. */
const FULL_OBJECT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const FETCH_FORMS = 'HEAD, <branch>, origin/<branch>, refs/heads/<branch> or refs/remotes/origin/<branch>';

/**
 * The only keys a clone's `.git/config` may set before nexus runs git there.
 * `plain`: `section.key` names with no subsection. `anyKey`: sections whose
 * every key is allowed, with no subsection. `subsection`: sections that need a
 * non-empty subsection, and the keys allowed under one. Sections and keys are
 * compared in lower case.
 */
const CLONE_CONFIG_ALLOWED = {
  plain: new Set([
    "core.repositoryformatversion",
    "core.filemode",
    "core.bare",
    "core.logallrefupdates",
    "core.ignorecase",
    "core.precomposeunicode",
    "core.symlinks",
    "extensions.objectformat",
    "extensions.refstorage",
    "user.name",
    "user.email",
    "pull.rebase",
    "pull.ff",
    "push.default",
    "push.autosetupremote",
    "commit.gpgsign",
    "tag.gpgsign",
  ]),
  anyKey: new Set(["advice"]),
  subsection: new Map<string, ReadonlySet<string>>([
    ["remote", new Set(["url", "pushurl", "fetch", "push", "tagopt"])],
    ["branch", new Set(["remote", "merge", "rebase", "pushremote"])],
  ]),
} as const;

/** Whether a config name as `git config --name-only` prints it is in `CLONE_CONFIG_ALLOWED`. */
function configAllowed(name: string): boolean {
  const first = name.indexOf(".");
  const last = name.lastIndexOf(".");
  if (first <= 0 || last === name.length - 1) return false;
  const section = name.slice(0, first).toLowerCase();
  const key = name.slice(last + 1).toLowerCase();
  if (first === last) return CLONE_CONFIG_ALLOWED.plain.has(`${section}.${key}`) || CLONE_CONFIG_ALLOWED.anyKey.has(section);
  const subsection = name.slice(first + 1, last);
  return subsection !== "" && (CLONE_CONFIG_ALLOWED.subsection.get(section)?.has(key) ?? false);
}

/** Whether the repository at `commonDir` borrows objects: a non-blank line in its `objects/info/alternates`. */
function borrowsObjects(commonDir: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(path.join(commonDir, "objects", "info", "alternates"), "utf8");
  } catch {
    return false;
  }
  return text.split("\n").some((line) => line.trim() !== "");
}

function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type Inspection =
  | { state: "absent"; record: null }
  | { state: "shelved"; record: null; shelf: ShelfRecord }
  | { state: "foreign"; record: WorkspaceRecord | null; mismatch: string | null }
  | { state: "present" | "missing"; record: WorkspaceRecord };

/**
 * Where a fetched base comes from. `ref` is origin's ref: `refs/heads/<b>`,
 * `HEAD` for origin's detached HEAD, or null for origin's HEAD as it is when
 * the fetch runs. `startPoint` is the configured `start_point`, for messages.
 */
interface FetchSpec {
  url: string;
  ref: string | null;
  startPoint: string;
  /** What a failure says before `: <git's words>`; default `start point "<startPoint>" could not be fetched from <url>`. */
  failure?: string;
}

/** What a clone is made from: the commit to check out, and the remote and depth to give it. */
interface ClonePlan {
  branch: string;
  /** The commit to check out; null when `fetch` decides it (a new clone with `fetch: true`). */
  baseCommit: string | null;
  /** The URL to set `origin` to; null keeps the source's own `origin` URL, else what `git clone` set. */
  origin: string | null;
  depth: number | null;
  /**
   * Null for a base from the checkout. Else, with `baseCommit` null, the base is
   * what this fetch gets; with `baseCommit` set (a recreate), the base is fetched
   * from here when the checkout lacks it. Either way the clone's remote-tracking
   * ref for `ref`, and `origin/HEAD`, end at the base.
   */
  fetch: FetchSpec | null;
  /**
   * With `push: stage`: origin's URL to look the card's branch up on before
   * anything else. When origin has it, the clone starts at its tip and
   * `baseCommit` and `fetch` are not used.
   */
  restoreFrom: string | null;
  /**
   * Resolves the base when `baseCommit` is null and `fetch` is null: run only
   * once the lookup on origin found no card branch, so a refusal it throws
   * comes after that lookup.
   */
  resolveBase: (() => Promise<string>) | null;
}

/** A clone made from the card's branch on origin. */
interface Restored {
  /** The URL as given (the record keeps it to fetch from again). */
  url: string;
  ref: string;
  commit: string;
}

/** What `cloneInto` made, for the record. */
interface CloneMade {
  /** The clone's `origin` URL. */
  origin: string;
  baseCommit: string;
  /** Origin's ref the base was fetched from (`refs/heads/<b>` or `HEAD`); null for a base from the checkout. */
  fetchedRef: string | null;
}

/** `push`: `"stage"`, or null when unset. */
function readPush(value: unknown): "stage" | null {
  if (value === undefined) return null;
  if (value === "stage") return "stage";
  throw new WorkspaceError(
    "invalid-config",
    `git-clone config key "push" must be stage; got ${JSON.stringify(value) ?? String(value)}`,
  );
}

/** `fetch`: a boolean or `"every_run"`; false when unset. */
function readFetch(value: unknown): boolean | "every_run" {
  if (value === undefined) return false;
  if (typeof value === "boolean" || value === "every_run") return value;
  throw new WorkspaceError(
    "invalid-config",
    `git-clone config key "fetch" must be true, false or every_run; got ${JSON.stringify(value) ?? String(value)}`,
  );
}

/**
 * `start_point` as a ref on origin, for `fetch: true`: null for origin's HEAD
 * (`HEAD`, `origin/HEAD`, `refs/remotes/origin/HEAD`), `refs/heads/<b>` for
 * `<b>`, `origin/<b>`, `refs/heads/<b>` and `refs/remotes/origin/<b>`. Any
 * other form (a commit id, a revision expression, a tag or other ref) is
 * refused `invalid-config`. The caller checks `<b>` with `check-ref-format`.
 */
function originRefOf(startPoint: string): string | null {
  const refuse = (why: string): WorkspaceError =>
    new WorkspaceError(
      "invalid-config",
      `git-clone config key "start_point": ${JSON.stringify(startPoint)} ${why}; with "fetch": true it must be one of ${FETCH_FORMS}`,
    );
  if (/^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(startPoint)) throw refuse("is a commit id, which cannot be fetched as a branch");
  if (/[~^:]|\.\.|@\{/.test(startPoint)) throw refuse("is a revision expression, not a branch");
  if (startPoint === "HEAD" || startPoint === "origin/HEAD" || startPoint === ORIGIN_HEAD) return null;
  let branch: string;
  if (startPoint.startsWith("refs/remotes/origin/")) branch = startPoint.slice("refs/remotes/origin/".length);
  else if (startPoint.startsWith("refs/heads/")) branch = startPoint.slice("refs/heads/".length);
  else if (startPoint.startsWith("refs/")) throw refuse("is not a branch");
  else if (startPoint.startsWith("origin/")) branch = startPoint.slice("origin/".length);
  else branch = startPoint;
  if (branch === "" || branch === "HEAD") throw refuse("does not name a branch");
  return `refs/heads/${branch}`;
}

/** The clone's remote-tracking ref for origin's `ref`: `refs/remotes/origin/<b>`, or `origin/HEAD` for `HEAD`. */
function trackingRefOf(ref: string): string {
  return ref === "HEAD" ? ORIGIN_HEAD : `refs/remotes/origin/${ref.slice("refs/heads/".length)}`;
}

/**
 * `ignore_untracked`: a list of gitignore-style patterns, matched from the
 * clone's top level; [] when unset. Refused: not a list, an empty string, a
 * non-string, a pattern starting with `!` (it could only take a file back out
 * of the list) and one holding a NUL or a line break.
 */
function readIgnoreUntracked(value: unknown): string[] {
  if (value === undefined) return [];
  const refuse = (why: string): WorkspaceError =>
    new WorkspaceError("invalid-config", `git-clone config key "ignore_untracked" ${why}; got ${JSON.stringify(value) ?? String(value)}`);
  if (!Array.isArray(value)) throw refuse("must be a list of gitignore-style patterns");
  for (const item of value) {
    if (typeof item !== "string") throw refuse("must list only strings");
    if (item.trim() === "") throw refuse("must not list an empty pattern");
    if (item.startsWith("!")) throw refuse(`must not list a pattern starting with "!" (${JSON.stringify(item)}): it lists files that may go, never ones that must stay`);
    if (/[\0\r\n]/.test(item)) throw refuse(`must not list a pattern holding a NUL or a line break (${JSON.stringify(item)})`);
  }
  return [...(value as string[])];
}

/** Every entry of `git status --porcelain=v1 -z`: its two status letters and its path (for a rename or copy, the new path). */
function parseStatusEntries(out: string): Array<{ xy: string; path: string }> {
  const fields = out.split("\0");
  const entries: Array<{ xy: string; path: string }> = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.length < 4) continue;
    entries.push({ xy: field.slice(0, 2), path: field.slice(3) });
    if (field[0] === "R" || field[0] === "C") i++;
  }
  return entries;
}

function splitNul(out: string): string[] {
  return out.split("\0").filter((p) => p !== "");
}

/** `depth`: a positive safe integer, as a number or a decimal string; null when unset. */
function readDepth(value: unknown): number | null {
  if (value === undefined) return null;
  const n =
    typeof value === "number" ? value : typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new WorkspaceError(
      "invalid-config",
      `git-clone config key "depth" must be a positive whole number of commits; got ${JSON.stringify(value) ?? String(value)}`,
    );
  }
  return n;
}

/** What `mergeCommits` did. */
export type MergeCommitsResult =
  | { outcome: "merged" }
  | { outcome: "conflict"; begun: boolean; commit: string; paths: string[]; pending: string[] }
  | { outcome: "refused"; message: string };

/** Why git would not start or finish merging `commit` at `ws`: the files in its way, else its own words. */
function mergeRefusal(ws: string, commit: string, ran: { stdout: string; stderr: string }): string {
  const text = `${ran.stderr}\n${ran.stdout}`;
  const paths = overwrittenPaths(text);
  const why = paths.length > 0 ? `uncommitted changes in the way: ${paths.join(", ")}` : (text.trim().split("\n")[0] ?? "");
  return `commit ${commit} could not be merged in workspace ${ws}: ${why}`;
}

export class GitCloneProvider implements WorkspaceProvider {
  readonly kind = "git-clone" as const;
  /** Real path of the source checkout's top level. */
  readonly checkout: string;
  /** Real path of the source's git common directory. */
  readonly commonDir: string;
  /** Real path of the directory the clones and `.nexus-transit` live in. */
  readonly base: string;
  readonly branchPrefix: string;
  readonly startPoint: string;
  /** The configured `origin` URL; null means the source's own `origin` URL, else the source itself. */
  readonly origin: string | null;
  /** Commits in a shallow clone; null for a full clone. */
  readonly depth: number | null;
  /** Whether a new clone fetches `start_point` from origin and starts there, rather than at the checkout's commit. True for `every_run` too. */
  readonly fetch: boolean;
  /**
   * `fetch: every_run`: every `provision` makes a new clone from `start_point`
   * fetched from origin, replacing the one there, so each run starts at
   * origin's tip with nothing a previous run left.
   */
  readonly everyRun: boolean;
  /** `stage`: the card's branch is pushed to origin after each run, and a clone made again starts from it. */
  readonly pushMode: "stage" | null;
  /** `ignore_untracked`: gitignore-style patterns of untracked files that never keep a clone; empty when unset. */
  readonly ignoreUntracked: readonly string[];
  /** With `fetch`: `start_point` as origin's ref (`originRefOf`); null for origin's HEAD. */
  private readonly fetchRef: string | null;
  private readonly fetchTimeoutMs: number;
  /** Plain git, for the source checkout and the staging directory. */
  private readonly source: GitCtx;
  /** Hardened git, for every existing workspace path: a capsule can write all of it. */
  private readonly clone: GitCtx;
  private readonly clock: () => number;
  /** The board's commit identity (`WorkspaceContext.commitIdentity`); null: the checkout's identity is copied, nothing is rewritten. */
  private readonly commitIdentity: ResolvedCommitIdentity | null;

  private constructor(
    fields: {
      checkout: string;
      commonDir: string;
      base: string;
      branchPrefix: string;
      startPoint: string;
      origin: string | null;
      depth: number | null;
      fetch: boolean;
      everyRun: boolean;
      fetchRef: string | null;
      push: "stage" | null;
      ignoreUntracked: string[];
    },
    ctx: WorkspaceContext,
  ) {
    this.checkout = fields.checkout;
    this.commonDir = fields.commonDir;
    this.base = fields.base;
    this.branchPrefix = fields.branchPrefix;
    this.startPoint = fields.startPoint;
    this.origin = fields.origin;
    this.depth = fields.depth;
    this.fetch = fields.fetch;
    this.everyRun = fields.everyRun;
    this.fetchRef = fields.fetchRef;
    this.pushMode = fields.push;
    this.ignoreUntracked = fields.ignoreUntracked;
    this.fetchTimeoutMs = ctx.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.source = { env: ctx.env, gitBinary: ctx.gitBinary };
    this.clone = { ...this.source, untrustedRepo: true };
    this.clock = ctx.clock ?? Date.now;
    this.commitIdentity = ctx.commitIdentity ?? null;
  }

  /**
   * Reads `config` (`repo`, `base`, `branch_prefix`, `start_point`, `origin`,
   * `depth`, `fetch`, `push`, `ignore_untracked`), finds the source checkout and refuses a base
   * inside it, inside its git common directory or inside the project
   * directory. With `fetch: true`, `start_point` must name a branch on origin
   * (`originRefOf`) rather than a commit in the checkout, and there must be an
   * origin URL to fetch from; with `push: stage`, there must be one to push to.
   * `fetch: every_run` is `fetch: true` plus a new clone on every provision,
   * and is refused with `push: stage`, which makes a clone from the card's
   * branch on origin instead.
   * Runs git read-only; writes nothing and contacts no remote.
   */
  static async create(config: Record<string, unknown>, ctx: WorkspaceContext): Promise<GitCloneProvider> {
    if (config === null || typeof config !== "object" || Array.isArray(config)) {
      readConfigStrings("git-clone", config, CONFIG_KEYS);
    }
    const { depth: rawDepth, fetch: rawFetch, push: rawPush, ignore_untracked: rawIgnore, ...rest } = config;
    const depth = readDepth(rawDepth);
    const ignoreUntracked = readIgnoreUntracked(rawIgnore);
    const fetchMode = readFetch(rawFetch);
    const fetch = fetchMode !== false;
    const everyRun = fetchMode === "every_run";
    const push = readPush(rawPush);
    if (everyRun && push !== null) {
      throw new WorkspaceError(
        "invalid-config",
        `git-clone config key "fetch": every_run makes a new clone from start_point before every run, and "push": stage makes a clone ` +
          `from the card's branch on origin; one clone cannot do both: give the stage that starts over a workspace_provider of its own without push`,
      );
    }
    const cfg = readConfigStrings("git-clone", rest, CONFIG_KEYS);
    const origin = cfg.origin ?? null;
    if (origin !== null && (origin === "" || origin.startsWith("-"))) {
      throw new WorkspaceError(
        "invalid-config",
        `git-clone config key "origin": ${JSON.stringify(origin)} is not a usable remote URL; it must be non-empty and must not start with "-"`,
      );
    }
    const source = await resolveGitSource("git-clone", cfg, ctx, { defaultBase: DEFAULT_BASE, noun: "clones", startPointOnOrigin: fetch });
    let fetchRef: string | null = null;
    if (fetch) {
      const git: GitCtx = { env: ctx.env, gitBinary: ctx.gitBinary };
      fetchRef = originRefOf(source.startPoint);
      if (fetchRef !== null && (await runGit(git, source.checkout, ["check-ref-format", fetchRef])).code !== 0) {
        throw new WorkspaceError(
          "invalid-config",
          `git-clone config key "start_point": ${JSON.stringify(source.startPoint)} does not name a valid branch; with "fetch": true it must be one of ${FETCH_FORMS}`,
        );
      }
      await fetchUrlOf(git, source.checkout, origin);
    }
    if (push !== null) await fetchUrlOf({ env: ctx.env, gitBinary: ctx.gitBinary }, source.checkout, origin, "push");
    return new GitCloneProvider({ ...source, origin, depth, fetch, everyRun, fetchRef, push, ignoreUntracked }, ctx);
  }

  /** The card's branch name in its clone, `<branch_prefix><cardId>`. */
  branchFor(cardId: string): string {
    return `${this.branchPrefix}${cardId}`;
  }

  locate(req: WorkspaceRequest): WorkspaceHandle {
    checkRequest(req);
    return { kind: this.kind, cardId: req.cardId, stage: req.stage, path: path.join(this.base, req.cardId) };
  }

  /**
   * `opts.startFrom` is read only for an `absent` workspace, and only when its
   * `repo` is this provider's checkout: the new clone starts from that ref as
   * it is now, not from `start_point`. A `present` or `missing` one ignores it.
   *
   * With `push: stage` and `opts.fromRemote` not false, an `absent` or
   * `missing` clone first looks the card's branch up on origin; when origin
   * has it, the clone starts at its tip with a new record (`restored` set),
   * before `startFrom`, `fetch` and `start_point`. A lookup that cannot reach
   * origin throws `fetch-failed` and leaves nothing behind.
   *
   * With `fetch: every_run` (`startOver`), an `absent`, `present` or `missing`
   * workspace gets a new clone from `start_point` fetched from origin, with
   * `startedOver` set; `opts` is ignored.
   *
   * A `shelved` workspace (not `every_run`) is built again from its shelf
   * before anything else (`rebuildFromShelf`), `opts` ignored, with
   * `unshelved` set.
   */
  async provision(req: WorkspaceRequest, opts?: ProvisionOptions): Promise<ProvisionResult> {
    const handle = this.locate(req);
    if (this.everyRun) {
      return withWorkspaceLock(handle.path, async (): Promise<ProvisionResult> => {
        const seen = await this.inspect(handle);
        if (seen.state === "foreign") throw this.foreignError(handle, seen.mismatch);
        return this.startOver(handle, seen.state === "shelved" ? null : seen.record, seen.state === "present");
      });
    }
    const startFrom = opts?.startFrom !== undefined && opts.startFrom.repo === this.checkout ? opts.startFrom : null;
    const fromRemote = this.pushMode !== null && opts?.fromRemote !== false;
    return withWorkspaceLock(handle.path, async (): Promise<ProvisionResult> => {
      const seen = await this.inspect(handle);
      // A shelved clone comes back as it was shelved, whatever else could start it.
      if (seen.state === "shelved") return { handle, created: true, unshelved: await this.rebuildFromShelf(handle, seen.shelf) };
      const restoreFrom = fromRemote && (seen.state === "absent" || seen.state === "missing")
        ? await fetchUrlOf(this.source, this.checkout, this.origin, "push")
        : null;
      const made = (restored: Restored | null): ProvisionResult =>
        restored === null
          ? { handle, created: true }
          : { handle, created: true, restored: { url: redactUrl(restored.url), ref: restored.ref, commit: restored.commit } };
      switch (seen.state) {
        case "absent":
          return made(await this.create(handle, startFrom, restoreFrom));
        case "present":
          // A shelf entry beside a clone is left from a shelve that stopped before its clone went; the clone is the card's work.
          await this.dropShelfEntry(handle.cardId);
          await this.configureIdentity(handle.path);
          return { handle, created: false };
        case "missing":
          return made(await this.recreate(handle, seen.record, restoreFrom));
        case "foreign":
          throw this.foreignError(handle, seen.mismatch);
      }
    });
  }

  async describe(handle: WorkspaceHandle): Promise<WorkspaceDescription> {
    checkHandle(this, handle);
    const seen = await this.inspect(handle);
    if (seen.state === "shelved") {
      const { record, shelvedAt, head } = seen.shelf;
      return {
        kind: this.kind,
        cardId: handle.cardId,
        path: handle.path,
        state: "shelved",
        provisionedBy: record.provisionedBy,
        provisionedAt: record.provisionedAt,
        detail: { ...record.detail, shelvedAt: String(shelvedAt), shelfHead: head, shelfStore: this.shelfStore() },
      };
    }
    const detail: Record<string, string> = { ...(seen.record?.detail ?? {}) };
    if (seen.state === "present") detail.head = (await gitOk(this.clone, handle.path, ["rev-parse", "HEAD"])).trim();
    return {
      kind: this.kind,
      cardId: handle.cardId,
      path: handle.path,
      state: seen.state,
      provisionedBy: seen.record?.provisionedBy ?? null,
      provisionedAt: seen.record?.provisionedAt ?? null,
      detail,
    };
  }

  async entryPoint(handle: WorkspaceHandle, opts?: EntryPointOptions): Promise<WorkspaceEntryPoint> {
    checkHandle(this, handle);
    return withWorkspaceLock(handle.path, async () => {
      const seen = await this.inspect(handle);
      if (seen.state === "foreign") throw this.foreignError(handle, seen.mismatch);
      if (seen.state !== "present") throw this.notPresent(handle, seen.state);
      const ws = handle.path;
      const untrusted = await this.checkClone(ws);
      return readEntryPoint(this.clone, ws, handle.cardId, untrusted, opts);
    });
  }

  /**
   * The file's blob id and, when HEAD holds exactly those bytes at `relPath`,
   * HEAD. Only on a `present` clone, under the hardened context and after
   * `checkClone`; a refusal is the note, with no other git run. Writes nothing.
   */
  async fileCommit(handle: WorkspaceHandle, relPath: string): Promise<WorkspaceFileCommit> {
    checkHandle(this, handle);
    const seen = await this.inspect(handle);
    if (seen.state !== "present") {
      return { blob: null, commit: null, note: `no commit: workspace ${handle.path} is ${seen.state}` };
    }
    const untrusted = await this.checkClone(handle.path);
    if (untrusted !== null) return { blob: null, commit: null, note: untrusted };
    return headFileCommit(this.clone, handle.path, relPath);
  }

  /**
   * Blob `blob`'s bytes, from the clone when it is `present` and `checkClone`
   * passes (hardened context), else from the source checkout. Runs only
   * `cat-file`; writes nothing.
   */
  async readBlob(handle: WorkspaceHandle, blob: string): Promise<WorkspaceBlobRead> {
    checkHandle(this, handle);
    const missing: string[] = [];
    const ws = handle.path;
    const seen = await this.inspect(handle);
    if (seen.state !== "present") {
      missing.push(`clone ${ws}: ${seen.state === "foreign" ? "not a clone nexus made" : "gone"}`);
    } else {
      const untrusted = await this.checkClone(ws);
      if (untrusted !== null) {
        missing.push(`clone ${ws}: ${untrusted}`);
      } else {
        const read = await readBlobAt(this.clone, ws, blob);
        if ("bytes" in read) return { bytes: read.bytes, from: ws };
        missing.push(`clone ${ws}: ${read.why}`);
      }
    }
    const read = await readBlobAt(this.source, this.checkout, blob);
    if ("bytes" in read) return { bytes: read.bytes, from: this.checkout };
    missing.push(`source checkout ${this.checkout}: ${read.why}`);
    return { missing };
  }

  /** With `opts.asBase`, the record's `baseCommit` becomes the target once the reset is done; every other recorded field stays. */
  async reset(handle: WorkspaceHandle, opts?: ResetOptions): Promise<ResetResult> {
    checkHandle(this, handle);
    const to = checkResetTo(opts, handle.path);
    const restore = checkRestore(opts, handle.path);
    const asBase = checkAsBase(opts, handle.path);
    return withWorkspaceLock(handle.path, async () => {
      const { branch, record, result } = await this.discoverReset(handle, to, restore, asBase);
      const ws = handle.path;
      await resetWorkTree(this.clone, ws, branch, { to, resetTo: result.detail.resetTo, restore });
      if (asBase) writeRecord(this.base, { ...record, detail: { ...record.detail, baseCommit: result.detail.resetTo } });
      return result;
    });
  }

  async previewReset(handle: WorkspaceHandle, opts?: ResetOptions): Promise<ResetResult> {
    checkHandle(this, handle);
    const to = checkResetTo(opts, handle.path);
    const restore = checkRestore(opts, handle.path);
    const asBase = checkAsBase(opts, handle.path);
    return withWorkspaceLock(handle.path, async () => (await this.discoverReset(handle, to, restore, asBase)).result);
  }

  /**
   * The tip of `start_point` now, fetched into the clone as `START_POINT_REF`:
   * with `fetch: true` origin's `start_point` branch (or origin's HEAD) from
   * the URL the source checkout gives (`fetchUrlOf`), never the clone's own
   * config, through the fetch relay (`fetchRelay()`) with the user's own git
   * config and credentials; else the commit `start_point` names in the source
   * checkout. Under the workspace lock and, in the clone, the hardened
   * context, after `checkClone`, under the fetch timeout; the fetch (its
   * objects and that one ref, and the relay's objects) is the only write. A
   * refused origin fetch throws `fetch-failed` naming its cause (no
   * credentials, credential refused, wrong scope, no access) and git's words;
   * a failed copy from the relay throws `provider-failed`.
   * `unmerged`: the commits reachable from `opts.since` (default the card's
   * branch) that neither the tip nor the recorded base reaches.
   */
  async startPointTip(handle: WorkspaceHandle, opts?: { since?: string }): Promise<StartPointTip> {
    checkHandle(this, handle);
    const since = checkSince(opts, handle.path);
    return withWorkspaceLock(handle.path, async (): Promise<StartPointTip> => {
      const seen = await this.inspect(handle);
      if (seen.state === "foreign") throw this.foreignError(handle, seen.mismatch);
      if (seen.state !== "present") throw this.notPresent(handle, seen.state);
      const { branch, baseCommit } = seen.record.detail;
      const ws = handle.path;
      const untrusted = await this.checkClone(ws);
      if (untrusted !== null) throw new WorkspaceError("untrusted", untrusted, ws);

      const fetched = await this.fetchStartPoint(ws, handle.cardId);
      if ("failed" in fetched) throw fetched.failed;
      const { commit, from, ref } = fetched;
      const tip = (await resolveCommit(this.clone, ws, `refs/heads/${branch}`, true)) === null ? "HEAD" : `refs/heads/${branch}`;
      const unmerged = await commitsNotIn(this.clone, ws, since ?? tip, [commit, baseCommit]);
      return { commit, startPoint: this.startPoint, source: fetched.source, from, ref, previousBase: baseCommit, unmerged };
    });
  }

  /**
   * Fetches the tip of `start_point` into the clone at `ws` as
   * `START_POINT_REF`. With `fetch`: origin's `start_point` branch (or
   * origin's HEAD), from the URL the source checkout gives (`fetchUrlOf`),
   * never the clone's own config, through the fetch relay
   * (`fetchThroughRelay`), so plain host git with the user's own git config
   * and credentials reaches origin and only the hardened context runs in the
   * clone; under the fetch timeout. Without `fetch`: the commit `start_point`
   * names in the source checkout, fetched from the checkout's path by the
   * hardened context; no relay is made. The caller holds the workspace lock
   * and has run `checkClone`. Never throws for a failure to read the tip: that
   * is `failed`, with where it was read from and why (`why`: for a refused
   * origin fetch, its cause and git's words, `describeFetchFailure`).
   */
  private async fetchStartPoint(
    ws: string,
    cardId: string,
  ): Promise<{ commit: string; from: string; ref: string; source: "origin" | "checkout" } | { failed: WorkspaceError; from: string; why: string }> {
    const source = this.fetch ? "origin" : "checkout";
    let from = this.checkout;
    const fail = (reason: "fetch-failed" | "provider-failed" | "invalid-config", why: string, message: string, cause?: unknown) => ({
      failed: new WorkspaceError(reason, message, ws, cause === undefined ? undefined : { cause }),
      from,
      why,
    });
    let url: string;
    let ref: string;
    let expected: string | null;
    try {
      if (this.fetch) {
        url = await fetchUrlOf(this.source, this.checkout, this.origin);
        from = redactUrl(url);
        ref = this.fetchRef ?? "HEAD";
        expected = null;
      } else {
        expected = await resolveCommit(this.source, this.checkout, this.startPoint);
        if (expected === null) {
          const why = `${JSON.stringify(this.startPoint)} no longer names a commit in ${this.checkout}`;
          return fail("invalid-config", why, `git-clone config key "start_point": ${why}`);
        }
        url = this.checkout;
        ref = this.startPoint;
      }
    } catch (err) {
      const why = oneLine(redactUrl(errorMessage(err)));
      return fail(err instanceof WorkspaceError ? (err.reason as "invalid-config") : "provider-failed", why, errorMessage(err), err);
    }
    let step: FetchStep;
    if (this.fetch) {
      step = await this.fetchThroughRelay(ws, cardId, url, ref);
    } else {
      step = await fetchStep("origin", () =>
        runGit({ ...this.clone, timeoutMs: this.fetchTimeoutMs }, ws, [...FETCH_ARGS, url, `+${expected}:${START_POINT_REF}`]),
      );
    }
    if (step !== null) {
      // Only git's own refusal is classified; a timeout or a git that cannot run is not.
      const why = step.refused ? describeFetchFailure(step.said) : oneLine(redactUrl(step.said));
      if (step.at === "copy") {
        return fail(
          "provider-failed",
          why,
          `workspace ${ws} could not copy start point ${JSON.stringify(this.startPoint)} from the relay ${this.fetchRelay()}: ${why}`,
          step.cause,
        );
      }
      return fail(
        this.fetch ? "fetch-failed" : "provider-failed",
        why,
        `workspace ${ws} could not fetch start point ${JSON.stringify(this.startPoint)} from ${from}: ${why}`,
        step.cause,
      );
    }
    const commit = await resolveCommit(this.clone, ws, START_POINT_REF, true);
    if (commit === null || (expected !== null && commit !== expected)) {
      const why = `${START_POINT_REF} names ${commit ?? "nothing"} after the fetch` + (expected === null ? "" : `, not ${expected}`);
      return fail(
        "provider-failed",
        why,
        `workspace ${ws}: ${START_POINT_REF} names ${commit ?? "nothing"} after fetching start point ${JSON.stringify(this.startPoint)} from ${from}` +
          (expected === null ? "" : `, not ${expected}`),
      );
    }
    return { commit, from, ref, source };
  }

  /**
   * The relay half of a `fetch: true` start-point fetch, under the relay's
   * lock (nested inside the clone's, as `push` nests its relay). Makes the
   * bare relay `fetchRelay()` when it has no HEAD (plain git, no templates,
   * the checkout's object format). Then plain host git, with the user's own
   * config and credentials (global and system config, credential helpers,
   * `url.*.insteadOf`, `http.*`, `core.sshCommand`), fetches origin's `ref`
   * from `url`, given on the command line and never stored in the relay, into
   * the relay as `<FETCH_RELAY_REF_PREFIX><cardId>`, with no depth limit so
   * the merge base of an old shallow base and the new tip stays reachable;
   * then the hardened context fetches that ref from the relay's path into the
   * clone as `START_POINT_REF`. The relay ref is deleted whatever happened, so
   * the relay holds no URL and no ref once it is done. Null when both fetches
   * worked, else the step that failed (`origin` or `copy`) and git's words.
   * No git runs in the clone under the user's config.
   */
  private async fetchThroughRelay(ws: string, cardId: string, url: string, ref: string, into: string = START_POINT_REF): Promise<FetchStep> {
    const relay = this.fetchRelay();
    const relayRef = `${FETCH_RELAY_REF_PREFIX}${cardId}`;
    return withWorkspaceLock(relay, async (): Promise<FetchStep> => {
      try {
        if (lstatOrNull(path.join(relay, "HEAD")) === null) await this.initBare(relay);
      } catch (err) {
        return { at: "origin", said: `the fetch relay ${relay} could not be made: ${errorMessage(err)}`, refused: false, cause: err };
      }
      try {
        const intoRelay = await fetchStep("origin", () =>
          runGit({ ...this.source, timeoutMs: this.fetchTimeoutMs }, relay, ["-c", "gc.auto=0", ...FETCH_ARGS, url, `+${ref}:${relayRef}`]),
        );
        if (intoRelay !== null) return intoRelay;
        return await fetchStep("copy", () =>
          runGit({ ...this.clone, timeoutMs: this.fetchTimeoutMs }, ws, [...FETCH_ARGS, relay, `+${relayRef}:${into}`]),
        );
      } finally {
        await runGit(this.source, relay, ["update-ref", "-d", relayRef]).catch(() => undefined);
      }
    });
  }

  /**
   * Moves the card's line of work onto `opts.onto` and records it as the
   * base. Under the workspace lock and the hardened context. Refuses, changing
   * nothing, a clone `checkClone` refuses (`untrusted`), a HEAD not on the
   * card's branch (`not-on-branch`), and a rebase, merge, cherry-pick or
   * revert under way or unmerged index entries (`in-progress`). Then:
   *
   * - HEAD already holds `onto`: `current` when the base is `onto` (nothing
   *   written), else `adopted` (only the record's base changes).
   * - The base is not in `onto`'s history and the card has commits of its own
   *   (reachable from its branch, from neither `onto` nor the base):
   *   `refused`, `rewritten`.
   * - Otherwise the uncommitted paths (`git status`, ignored files left out)
   *   go into one temporary commit, `git rebase <onto>` replays the card's
   *   commits and that commit (when the base is not in `onto`'s history, only
   *   that commit: `git rebase --onto <onto> HEAD~1`), and the temporary
   *   commit is undone with `reset --mixed`, so its paths are uncommitted
   *   again and its new files untracked. `moved` without commits of its own,
   *   else `rebased`. Merge commits are linearised, as git does by default.
   *
   * A replay git cannot finish is `conflict`: the rebase is aborted and the
   * temporary commit undone, so HEAD, the branch, the working tree's bytes and
   * the untracked files are as they were and the record is unchanged. Writes
   * only in the clone and its record; an ignored file at a path `onto`
   * tracks is replaced, as git always does.
   */
  async rebase(handle: WorkspaceHandle, opts: RebaseOptions): Promise<WorkspaceRebaseResult> {
    checkHandle(this, handle);
    const onto: unknown = opts?.onto;
    if (typeof onto !== "string" || !FULL_OBJECT.test(onto)) {
      throw new WorkspaceError(
        "invalid-request",
        `workspace ${handle.path} cannot be rebased onto ${JSON.stringify(onto) ?? String(onto)}: it must be a full commit object name`,
        handle.path,
      );
    }
    return withWorkspaceLock(handle.path, async (): Promise<WorkspaceRebaseResult> => {
      const seen = await this.inspect(handle);
      if (seen.state === "foreign") throw this.foreignError(handle, seen.mismatch);
      if (seen.state !== "present") throw this.notPresent(handle, seen.state);
      const record = seen.record;
      const { branch, baseCommit } = record.detail;
      const ws = handle.path;
      const untrusted = await this.checkClone(ws);
      if (untrusted !== null) return { outcome: "refused", reason: "untrusted", message: untrusted };
      const symbolic = await runGit(this.clone, ws, ["symbolic-ref", "-q", "HEAD"]);
      if (symbolic.code !== 0 || symbolic.stdout.trim() !== `refs/heads/${branch}`) {
        return { outcome: "refused", reason: "not-on-branch", message: `HEAD is not on ${branch} in workspace ${ws}` };
      }
      const busy = await this.operationInProgress(ws);
      if (busy !== null) return { outcome: "refused", reason: "in-progress", message: `workspace ${ws} has a ${busy} in progress` };
      if ((await resolveCommit(this.clone, ws, onto)) !== onto) {
        throw new WorkspaceError("invalid-request", `workspace ${ws} cannot be rebased onto ${onto}: it names no commit there`, ws);
      }

      const previousHead = (await gitOk(this.clone, ws, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
      if (await this.isAncestor(ws, onto, previousHead)) {
        if (baseCommit === onto) return { outcome: "current", base: onto, head: previousHead };
        const tracking = await this.moveTrunkTracking(ws, onto);
        writeRecord(this.base, { ...record, detail: { ...record.detail, baseCommit: onto } });
        return { outcome: "adopted", previousBase: baseCommit, base: onto, head: previousHead, tracking };
      }
      const own = (await commitsNotIn(this.clone, ws, `refs/heads/${branch}`, [onto, baseCommit])).reverse();
      const baseInOnto = await this.isAncestor(ws, baseCommit, onto);
      if (!baseInOnto && own.length > 0) {
        return {
          outcome: "refused",
          reason: "rewritten",
          message:
            `start point moved to ${onto.slice(0, 12)}, which does not contain the card's base ${baseCommit.slice(0, 12)}; ` +
            `the card's commits cannot be told apart from the old start point's`,
        };
      }
      const carried = sortedPaths(parseStatusPaths(await gitOk(this.clone, ws, STATUS_ARGS)));
      const env = await this.rebaseEnv(ws);
      const git: GitCtx = { ...this.clone, env };

      let temp: string | null = null;
      const undoTemp = async (): Promise<void> => {
        if (temp === null) return;
        const at = await resolveCommit(this.clone, ws, "HEAD");
        if (at === temp) await gitOk(this.clone, ws, ["reset", "--mixed", "--quiet", "HEAD~1"]);
      };
      try {
        if (carried.length > 0) {
          await gitOk(git, ws, ["add", "-A"]);
          await gitOk(git, ws, ["-c", "commit.gpgsign=false", "commit", "--no-verify", "--quiet", "-m", REBASE_CARRY_MESSAGE]);
          temp = (await gitOk(this.clone, ws, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
        }
        const replay = baseInOnto ? [onto] : ["--onto", onto, temp === null ? "HEAD" : "HEAD~1"];
        const ran = await runGit(git, ws, [...REBASE_CONFIG, "rebase", "--no-autosquash", ...replay]);
        if (ran.code !== 0) return await this.abortRebase(ws, git, ran, temp, own, baseCommit, onto, undoTemp);
      } catch (err) {
        await this.abandonRebase(ws, git, undoTemp);
        throw err;
      }

      // A temporary commit git dropped as already in `onto` left nothing to undo.
      const after = (await gitOk(this.clone, ws, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
      if (temp !== null && after !== onto && (await gitOk(this.clone, ws, ["log", "-1", "--format=%B", after])).trim() === REBASE_CARRY_MESSAGE) {
        await gitOk(this.clone, ws, ["reset", "--mixed", "--quiet", "HEAD~1"]);
      }
      const head = (await gitOk(this.clone, ws, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
      const tracking = await this.moveTrunkTracking(ws, onto);
      writeRecord(this.base, { ...record, detail: { ...record.detail, baseCommit: onto } });
      if (own.length === 0) return { outcome: "moved", previousBase: baseCommit, base: onto, previousHead, head, carried, tracking };
      const { commits, skipped } = await this.matchReplayed(ws, own, onto, head);
      return { outcome: "rebased", previousBase: baseCommit, base: onto, previousHead, head, commits, skipped, carried, tracking };
    });
  }

  /**
   * Points the clone's remote-tracking ref for `start_point`'s branch
   * (`trunkTrackingRef`) at `onto`, the base the card now sits on, so a run's
   * `git diff origin/<trunk>...HEAD` counts only the card's own changes. A
   * local `update-ref --no-deref` in the hardened context, under the caller's
   * lock: `onto` is already in the clone (`startPointTip` fetched it), so
   * nothing is fetched again. Not written when it already holds `onto`. Null
   * when `start_point` names no branch, touching no ref. A failed write throws
   * `provider-failed`; the caller has not written the record yet, so the next
   * rebase onto the same commit is `adopted` and writes both.
   */
  private async moveTrunkTracking(ws: string, onto: string): Promise<TrackingRefMove | null> {
    const ref = await this.trunkTrackingRef(ws);
    if (ref === null) return null;
    const previous = await resolveCommit(this.clone, ws, ref, true);
    if (previous !== onto) {
      const r = await runGit(this.clone, ws, ["update-ref", "--no-deref", ref, onto]);
      if (r.code !== 0) {
        const said = r.stderr.trim() || r.stdout.trim() || `git update-ref exited ${r.code}`;
        throw new WorkspaceError("provider-failed", `workspace ${ws}: ${ref} could not be moved to ${onto}: ${oneLine(said)}`, ws);
      }
    }
    return { ref, previous };
  }

  /** Runs `body` on a present, trusted clone under its lock. */
  private async inClone<T>(handle: WorkspaceHandle, body: (ws: string, record: WorkspaceRecord) => Promise<T>): Promise<T> {
    checkHandle(this, handle);
    return withWorkspaceLock(handle.path, async (): Promise<T> => {
      const seen = await this.inspect(handle);
      if (seen.state === "foreign") throw this.foreignError(handle, seen.mismatch);
      if (seen.state !== "present") throw this.notPresent(handle, seen.state);
      const untrusted = await this.checkClone(handle.path);
      if (untrusted !== null) throw new WorkspaceError("untrusted", untrusted, handle.path);
      return body(handle.path, seen.record);
    });
  }

  /**
   * Whether `commit`'s changes are all in `tip`: an ancestor of it, or merging
   * it into `tip` changes nothing, as after a squash merge.
   */
  private async contained(ws: string, commit: string, tip: string): Promise<boolean> {
    if (await this.isAncestor(ws, commit, tip)) return true;
    const merged = await runGit(this.clone, ws, ["merge-tree", "--write-tree", tip, commit]);
    if (merged.code !== 0) return false;
    return merged.stdout.split("\n")[0] === (await gitOk(this.clone, ws, ["rev-parse", "--verify", `${tip}^{tree}`])).trim();
  }

  /** Brings `commit` of origin's `branch` into the clone, kept under `refs/remotes/` so it counts as pushed. False when it did not come. */
  private async fetchCommit(ws: string, cardId: string, branch: string, commit: string): Promise<boolean> {
    if ((await resolveCommit(this.clone, ws, commit)) !== commit) {
      const url = await fetchUrlOf(this.source, this.checkout, this.origin);
      const step = await this.fetchThroughRelay(ws, cardId, url, `refs/heads/${branch}`, "refs/remotes/nexus-transit/dependency-tip");
      if (step !== null || (await resolveCommit(this.clone, ws, commit)) !== commit) return false;
    }
    await gitOk(this.clone, ws, ["update-ref", "--no-deref", `refs/remotes/nexus-transit/dependency/${commit}`, commit]);
    return true;
  }

  /**
   * A dependency's pushed `commit`: `contained` when `startTip` already has its
   * changes, `needed` when the clone holds it to merge. Throws `fetch-failed`
   * when origin's `branch` does not give it.
   */
  async fetchDependency(handle: WorkspaceHandle, opts: { branch: string; commit: string; startTip: string }): Promise<"contained" | "needed"> {
    return this.inClone(handle, async (ws) => {
      if (!(await this.fetchCommit(ws, handle.cardId, opts.branch, opts.commit))) {
        throw new WorkspaceError("fetch-failed", `workspace ${ws} could not fetch commit ${opts.commit} of dependency branch ${opts.branch}`, ws);
      }
      return (await this.contained(ws, opts.commit, opts.startTip)) ? "contained" : "needed";
    });
  }

  /**
   * Merges into the card's branch every one of `deps` and `startTip` that
   * merges cleanly, in that order, until a pass over what is left merges none.
   * What is left conflicts: `commit` is the first, not started (`begun` false),
   * and `pending` the others that it does not contain. A merge the board began
   * earlier (`MERGE_HEAD` is one of `known`, or in `startTip`) is returned as
   * it stands, `begun`, with nothing else merged. The trunk's tracking ref
   * moves to `startTip` every time, so `origin/<trunk>...HEAD` never shows
   * what other cards landed.
   */
  async mergeCommits(handle: WorkspaceHandle, opts: { deps: readonly string[]; startTip: string; known: readonly string[] }): Promise<MergeCommitsResult> {
    return this.inClone(handle, async (ws, record): Promise<MergeCommitsResult> => {
      const { startTip } = opts;
      const symbolic = await runGit(this.clone, ws, ["symbolic-ref", "-q", "HEAD"]);
      if (symbolic.code !== 0 || symbolic.stdout.trim() !== `refs/heads/${record.detail.branch}`) {
        return { outcome: "refused", message: `HEAD is not on ${record.detail.branch} in workspace ${ws}` };
      }
      const commits = [...opts.deps, startTip];
      const without = async (of: readonly string[], tips: readonly string[]): Promise<string[]> => {
        const left: string[] = [];
        for (const c of of) {
          let has = false;
          for (const tip of tips) has ||= await this.isAncestor(ws, c, tip);
          if (!has) left.push(c);
        }
        return left;
      };
      const busy = await this.operationInProgress(ws);
      if (busy !== null) {
        const theirs = busy === "merge" ? await resolveCommit(this.clone, ws, "MERGE_HEAD") : null;
        if (theirs === null || !(opts.known.includes(theirs) || commits.includes(theirs) || (await this.isAncestor(ws, theirs, startTip)))) {
          return { outcome: "refused", message: `workspace ${ws} has a ${busy} in progress` };
        }
        await this.moveTrunkTracking(ws, startTip);
        const paths = sortedPaths(await unmergedPaths(this.clone, ws));
        return { outcome: "conflict", begun: true, commit: theirs, paths, pending: await without(commits, ["HEAD", theirs]) };
      }
      const git: GitCtx = { ...this.clone, env: await this.rebaseEnv(ws) };
      let left = [...commits];
      let paths: string[] = [];
      for (let merged = true; merged; ) {
        merged = false;
        const conflicting: string[] = [];
        for (const commit of left) {
          if (await this.isAncestor(ws, commit, "HEAD")) continue;
          const tried = await runGit(this.clone, ws, ["merge-tree", "--write-tree", "--name-only", "-z", "HEAD", commit]);
          if (tried.code === 1) {
            const parts = tried.stdout.split("\0");
            if (conflicting.length === 0) paths = sortedPaths(parts.slice(1, parts.indexOf("", 1)));
            conflicting.push(commit);
            continue;
          }
          const ran = await runGit(git, ws, [...REBASE_CONFIG, "merge", "--no-edit", "--no-verify", "-m", `Merge ${commit}`, commit]);
          if (ran.code !== 0) {
            if ((await this.operationInProgress(ws)) !== null) await gitOk(git, ws, ["merge", "--abort"]);
            await this.moveTrunkTracking(ws, startTip);
            return { outcome: "refused", message: mergeRefusal(ws, commit, ran) };
          }
          merged = true;
        }
        left = conflicting;
      }
      await this.moveTrunkTracking(ws, startTip);
      if (record.detail.baseCommit !== startTip && (await this.isAncestor(ws, startTip, "HEAD"))) {
        writeRecord(this.base, { ...record, detail: { ...record.detail, baseCommit: startTip } });
      }
      if (left.length === 0) return { outcome: "merged" };
      return { outcome: "conflict", begun: false, commit: left[0], paths, pending: await without(left.slice(1), [left[0]]) };
    });
  }

  /**
   * Starts the merge of `commit` and leaves its conflicts in the working tree
   * and index, for the run to edit, add and commit. `git merge` runs here
   * because a capsule may not execute the subcommands it needs. Null when it is
   * left, or when it merged after all; else why git refused, with nothing changed.
   */
  async beginMerge(handle: WorkspaceHandle, commit: string): Promise<string | null> {
    return this.inClone(handle, async (ws) => {
      const git: GitCtx = { ...this.clone, env: await this.rebaseEnv(ws) };
      const ran = await runGit(git, ws, [...REBASE_CONFIG, "merge", "--no-edit", "--no-verify", "-m", `Merge ${commit}`, commit]);
      return ran.code === 0 || (await this.operationInProgress(ws)) !== null ? null : mergeRefusal(ws, commit, ran);
    });
  }

  /** Why the merge of `commit` that `beginMerge` left is not finished, or null when the card's branch holds it. */
  async unfinishedMerge(handle: WorkspaceHandle, commit: string): Promise<string | null> {
    return this.inClone(handle, async (ws, record) => {
      const busy = await this.operationInProgress(ws);
      if (busy !== null) {
        const paths = sortedPaths(await unmergedPaths(this.clone, ws));
        return paths.length > 0 ? `conflicts are left in ${paths.join(", ")}` : `the ${busy} was not committed`;
      }
      return (await this.isAncestor(ws, commit, `refs/heads/${record.detail.branch}`)) ? null : `${record.detail.branch} does not hold it`;
    });
  }

  /** Whether the dependency's pushed `latest` still has `commit` under it. Throws `fetch-failed` when `latest` does not come. */
  async builtOn(handle: WorkspaceHandle, opts: { branch: string; latest: string; commit: string }): Promise<boolean> {
    return this.inClone(handle, async (ws) => {
      if (!(await this.fetchCommit(ws, handle.cardId, opts.branch, opts.latest))) {
        throw new WorkspaceError("fetch-failed", `workspace ${ws} could not fetch commit ${opts.latest} of dependency branch ${opts.branch}`, ws);
      }
      return this.isAncestor(ws, opts.commit, opts.latest);
    });
  }

  /**
   * Puts the card's branch and working tree at `onto`, dropping its commits,
   * uncommitted changes and any merge or rebase under way; untracked files stay.
   * The old tip is kept under `refs/remotes/nexus-transit/discarded/`, so a
   * teardown does not count it as unpushed. Returns that tip.
   */
  async discardWork(handle: WorkspaceHandle, onto: string): Promise<string> {
    return this.inClone(handle, async (ws, record) => {
      const { branch } = record.detail;
      const previous = (await resolveCommit(this.clone, ws, `refs/heads/${branch}`, true)) ?? onto;
      await gitOk(this.clone, ws, ["update-ref", "--no-deref", `refs/remotes/nexus-transit/discarded/${previous}`, previous]);
      if ((await this.operationInProgress(ws)) === "rebase") await gitOk(this.clone, ws, [...REBASE_CONFIG, "rebase", "--quit"]);
      await gitOk(this.clone, ws, ["checkout", "--quiet", "--force", "-B", branch, onto]);
      await this.moveTrunkTracking(ws, onto);
      writeRecord(this.base, { ...record, detail: { ...record.detail, baseCommit: onto } });
      return previous;
    });
  }

  /**
   * For each of `commits` the card's branch took from a dependency: `landed`
   * when `startTip` has its changes, `gone` when the branch holds none of what
   * it adds to `startTip`, else `held`. A commit is also landed when the branch
   * holds a later, landed one of `commits` on top of it: the branch then has
   * what landed, so a squash merge releases the commits a fix replaced.
   */
  async dependencyState(
    handle: WorkspaceHandle,
    opts: { commits: readonly string[]; startTip: string },
  ): Promise<Map<string, "landed" | "gone" | "held">> {
    return this.inClone(handle, async (ws, record) => {
      const state = new Map<string, "landed" | "gone" | "held">();
      const present: string[] = [];
      for (const commit of opts.commits) {
        // A commit the clone does not even have is on none of its branches.
        if ((await resolveCommit(this.clone, ws, commit)) === commit) present.push(commit);
        else state.set(commit, "gone");
      }
      const landed: string[] = [];
      const covering: string[] = [];
      for (const commit of present) {
        if (!(await this.contained(ws, commit, opts.startTip))) continue;
        landed.push(commit);
        if (await this.isAncestor(ws, commit, "HEAD")) covering.push(commit);
      }
      const busy = (await this.operationInProgress(ws)) !== null;
      const revs = async (from: string) => (await gitOk(this.clone, ws, ["rev-list", from, "--not", opts.startTip])).split("\n").filter(Boolean);
      const mine = new Set([...(await revs("HEAD")), ...(await revs(`refs/heads/${record.detail.branch}`))]);
      for (const commit of present) {
        let isLanded = landed.includes(commit);
        for (const later of covering) isLanded ||= await this.isAncestor(ws, commit, later);
        if (isLanded) state.set(commit, "landed");
        else state.set(commit, busy || (await revs(commit)).some((c) => mine.has(c)) ? "held" : "gone");
      }
      return state;
    });
  }

  /**
   * The clone's remote-tracking ref for the branch `start_point` names on
   * origin, or null when it names none. Reads only. With `fetch`: the
   * tracking ref of `start_point`'s branch; for origin's HEAD, the target of
   * the clone's symbolic `refs/remotes/origin/HEAD` under
   * `refs/remotes/origin/`, else `refs/remotes/origin/HEAD` itself when it is
   * a plain ref, else null. Without `fetch`: `git rev-parse
   * --symbolic-full-name <start_point>` in the checkout, where
   * `refs/heads/<b>` or `refs/remotes/origin/<b>` gives
   * `refs/remotes/origin/<b>` and anything else (a tag, a commit id, a
   * revision expression, a detached HEAD, a failure) gives null.
   */
  private async trunkTrackingRef(ws: string): Promise<string | null> {
    if (this.fetch) {
      if (this.fetchRef !== null) return trackingRefOf(this.fetchRef);
      const sym = await runGit(this.clone, ws, ["symbolic-ref", "-q", ORIGIN_HEAD]);
      if (sym.code === 0) {
        const target = sym.stdout.trim();
        return target.startsWith("refs/remotes/origin/") && target !== ORIGIN_HEAD ? target : null;
      }
      const plain = await runGit(this.clone, ws, ["show-ref", "--verify", "--quiet", ORIGIN_HEAD]);
      return plain.code === 0 ? ORIGIN_HEAD : null;
    }
    const r = await runGit(this.source, this.checkout, ["rev-parse", "--symbolic-full-name", this.startPoint]);
    if (r.code !== 0) return null;
    const full = r.stdout.trim();
    if (full.includes("\n")) return null;
    const m = /^refs\/(?:heads|remotes\/origin)\/(.+)$/.exec(full);
    if (m === null || m[1] === "HEAD") return null;
    return `refs/remotes/origin/${m[1]}`;
  }

  /** Which operation the clone at `ws` is in the middle of, or null: its state files, then unmerged index entries. */
  private async operationInProgress(ws: string): Promise<"rebase" | "merge" | "cherry-pick" | "revert" | null> {
    const gitDir = path.join(ws, ".git");
    if (lstatOrNull(path.join(gitDir, "rebase-merge")) !== null || lstatOrNull(path.join(gitDir, "rebase-apply")) !== null) return "rebase";
    if (lstatOrNull(path.join(gitDir, "MERGE_HEAD")) !== null) return "merge";
    if (lstatOrNull(path.join(gitDir, "CHERRY_PICK_HEAD")) !== null) return "cherry-pick";
    if (lstatOrNull(path.join(gitDir, "REVERT_HEAD")) !== null) return "revert";
    if ((await unmergedPaths(this.clone, ws)).length > 0) return "merge";
    return null;
  }

  /** `git merge-base --is-ancestor a b`: exit 0 yes, 1 no, anything else a failure. */
  private async isAncestor(ws: string, a: string, b: string): Promise<boolean> {
    const args = ["merge-base", "--is-ancestor", a, b];
    const r = await runGit(this.clone, ws, args);
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw gitFailed(this.clone, ws, args, r);
  }

  /**
   * The environment a rebase runs git under: no editor, and the clone's own
   * `user.name`/`user.email`, else `FALLBACK_IDENTITY`, as committer (and as
   * author of the temporary commit). Replayed commits keep their author.
   */
  private async rebaseEnv(ws: string): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = { ...(this.clone.env ?? process.env), GIT_EDITOR: ":", GIT_SEQUENCE_EDITOR: ":" };
    if ((await runGit(this.clone, ws, ["config", "--get", "user.name"])).code !== 0) {
      env.GIT_AUTHOR_NAME = FALLBACK_IDENTITY.name;
      env.GIT_COMMITTER_NAME = FALLBACK_IDENTITY.name;
    }
    if ((await runGit(this.clone, ws, ["config", "--get", "user.email"])).code !== 0) {
      env.GIT_AUTHOR_EMAIL = FALLBACK_IDENTITY.email;
      env.GIT_COMMITTER_EMAIL = FALLBACK_IDENTITY.email;
    }
    return env;
  }

  /**
   * A replay git could not finish: reads the conflicting paths and the commit
   * it stopped at (null for the temporary commit, or when it stopped before
   * applying anything), aborts, undoes the temporary commit, and returns
   * `conflict`.
   */
  private async abortRebase(
    ws: string,
    git: GitCtx,
    ran: GitResult,
    temp: string | null,
    own: readonly DroppedCommit[],
    previousBase: string,
    onto: string,
    undoTemp: () => Promise<void>,
  ): Promise<WorkspaceRebaseResult> {
    const said = ran.stderr + "\n" + ran.stdout;
    let paths = splitNul(await gitOk(this.clone, ws, ["diff", "--name-only", "--diff-filter=U", "-z"]));
    if (paths.length === 0) paths = overwrittenPaths(said);
    let at: DroppedCommit | null = null;
    let stopped: string | null = null;
    try {
      stopped = fs.readFileSync(path.join(ws, ".git", "rebase-merge", "stopped-sha"), "utf8").trim();
    } catch {
      stopped = null;
    }
    const stoppedAt = stopped === null || stopped === "" ? null : await resolveCommit(this.clone, ws, stopped);
    if (stoppedAt !== null && stoppedAt !== temp) {
      const known = own.find((c) => c.commit === stoppedAt);
      at = known ?? { commit: stoppedAt, subject: (await gitOk(this.clone, ws, ["log", "-1", "--format=%s", stoppedAt])).trim() };
    }
    await this.abandonRebase(ws, git, undoTemp);
    return { outcome: "conflict", previousBase, tip: onto, at, paths: sortedPaths(paths), message: rebaseSummary(said, ran.code) };
  }

  /** Aborts a rebase the clone is in the middle of, then undoes the temporary commit. */
  private async abandonRebase(ws: string, git: GitCtx, undoTemp: () => Promise<void>): Promise<void> {
    const gitDir = path.join(ws, ".git");
    if (lstatOrNull(path.join(gitDir, "rebase-merge")) !== null || lstatOrNull(path.join(gitDir, "rebase-apply")) !== null) {
      await gitOk(git, ws, [...REBASE_CONFIG, "rebase", "--abort"]);
    }
    await undoTemp();
  }

  /**
   * Pairs the card's own commits (oldest first) with the commits the rebase
   * made from them in `onto..head`: a rebase keeps each commit's author, date
   * and message. An own commit with no such pair was dropped (`skipped`): its
   * change was already in `onto`, it became empty, or it was a merge commit
   * the rebase linearised.
   */
  private async matchReplayed(
    ws: string,
    own: readonly DroppedCommit[],
    onto: string,
    head: string,
  ): Promise<{ commits: RebasedCommit[]; skipped: DroppedCommit[] }> {
    const keyed = async (range: string[]): Promise<Array<{ commit: string; subject: string; key: string }>> =>
      (await gitOk(this.clone, ws, ["log", "-z", "--reverse", "--date=raw", "--format=%H%x1f%s%x1f%an%x1f%ae%x1f%ad%x1f%B", ...range, "--"]))
        .split("\0")
        .map((entry) => entry.replace(/^\n/, ""))
        .filter((entry) => entry !== "")
        .map((entry) => {
          const [commit = "", subject = "", ...rest] = entry.split("\x1f");
          return { commit, subject, key: rest.join("\x1f").trimEnd() };
        });
    const made = await keyed([`${onto}..${head}`]);
    const order = new Map(own.map((c, i) => [c.commit, i]));
    const ownKeyed = (own.length === 0 ? [] : await keyed(["--no-walk", ...own.map((c) => c.commit)])).sort(
      (a, b) => (order.get(a.commit) ?? 0) - (order.get(b.commit) ?? 0),
    );
    const free = new Map<string, Array<{ commit: string; subject: string }>>();
    for (const m of made) free.set(m.key, [...(free.get(m.key) ?? []), m]);
    const from = new Map<string, string>();
    const skipped: DroppedCommit[] = [];
    for (const o of ownKeyed) {
      const pair = free.get(o.key)?.shift();
      if (pair === undefined) skipped.push({ commit: o.commit, subject: o.subject });
      else from.set(pair.commit, o.commit);
    }
    const commits = made.filter((m) => from.has(m.commit)).map((m) => ({ from: from.get(m.commit)!, commit: m.commit, subject: m.subject }));
    return { commits, skipped };
  }

  /**
   * What a reset discards: the changed and untracked paths `git status` and
   * `git clean -n` list (ignored files too, unless resetting to `to`), and the
   * commits on the card's branch since the target, `to` or the base. `reset`
   * and `previewReset` share it, so the two cannot disagree. Refuses,
   * `untrusted`, a clone `checkClone` refuses, before any other git there.
   * With `restore`, checks the snapshot after that and `to`, before anything
   * changes (`snapshot-gone`), and leaves out of `discarded` every path the
   * restore puts back as it is now.
   */
  private async discoverReset(
    handle: WorkspaceHandle,
    to: string | null,
    restore: WorkspaceSnapshot | null,
    asBase = false,
  ): Promise<{ branch: string; record: WorkspaceRecord; result: ResetResult }> {
    const seen = await this.inspect(handle);
    if (seen.state === "foreign") throw this.foreignError(handle, seen.mismatch);
    if (seen.state !== "present") throw this.notPresent(handle, seen.state);
    const { branch, baseCommit } = seen.record.detail;
    const ws = handle.path;
    const untrusted = await this.checkClone(ws);
    if (untrusted !== null) throw new WorkspaceError("untrusted", untrusted, ws);
    const target = to === null ? baseCommit : await resolveResetTo(this.clone, ws, to);
    if (restore !== null) await verifySnapshot(this.clone, ws, restore, target);

    const statusPaths = parseStatusPaths(await gitOk(this.clone, ws, STATUS_ARGS));
    const cleanPaths = parseCleanPaths(await gitOk(this.clone, ws, ["clean", to === null ? "-ffdxn" : "-ffdn"]));
    const discarded =
      restore === null
        ? sortedPaths([...statusPaths, ...cleanPaths])
        : await restoreDiscards(this.clone, ws, restore, statusPaths, cleanPaths);

    const tip = await resolveCommit(this.clone, ws, `refs/heads/${branch}`);
    const commits = await commitsSince(this.clone, ws, target, tip);
    const detail: Record<string, string> = { baseCommit, resetTo: target, droppedCommits: String(commits.length) };
    if (restore !== null) detail.restoredFrom = restore.id;
    if (asBase) detail.newBase = target;
    return { branch, record: seen.record, result: { path: ws, discarded, commits, detail } };
  }

  /**
   * With `opts.keepBranch` `source`, a `present` clone that passes the trust and
   * dirty checks first has its card branch fetched into the source checkout as
   * `refs/heads/<branch>`, a fast-forward or a new ref and nothing else; a fetch
   * git refuses, or a ref that does not end at the branch's tip, is refused
   * `keep-branch` and the clone stays. The safety check then counts the kept tip
   * as reached. A `missing` clone has nothing to keep and is removed as without it.
   *
   * Untracked files matching `ignore_untracked` never count as uncommitted;
   * they go with the clone (`ignored`). Refs whose commits no remote-tracking
   * ref reaches are then checked against the trunk (`mergedRefs`): only those
   * the trunk does not already hold refuse `unpushed`; the rest are `merged`.
   * A `shelved` clone is `absent` here: its shelf is left as it is.
   */
  async teardown(handle: WorkspaceHandle, opts?: TeardownOptions): Promise<TeardownResult> {
    checkHandle(this, handle);
    const keepBranch = opts?.keepBranch === "source";
    return withWorkspaceLock(handle.path, async (): Promise<TeardownResult> => {
      const seen = await this.inspect(handle);
      const ws = handle.path;
      // A shelved clone has nothing at its path; its shelf stays until the card runs again or is cleared or deleted.
      if (seen.state === "absent" || seen.state === "shelved") return { outcome: "absent", path: ws };
      if (seen.state === "foreign") {
        return { outcome: "refused", path: ws, reason: "foreign", message: seen.mismatch ?? foreignMessage(ws), paths: [] };
      }

      if (seen.state === "present") {
        const untrusted = await this.checkClone(ws);
        if (untrusted !== null) return { outcome: "refused", path: ws, reason: "untrusted", message: untrusted, paths: [] };
        const { changed, ignored } = await this.uncommitted(ws);
        if (changed.length > 0) {
          const shown = changed.slice(0, DIRTY_LIST_LIMIT).join(", ") + (changed.length > DIRTY_LIST_LIMIT ? ", …" : "");
          return {
            outcome: "refused",
            path: ws,
            reason: "dirty",
            message:
              `workspace ${ws} has uncommitted changes in ${changed.length} path(s): ${shown}; ` +
              `commit or discard them, or reset the workspace, then tear it down again`,
            paths: changed,
          };
        }
        let keptBranch: KeptBranch | null = null;
        if (keepBranch) {
          const kept = await this.keepBranch(ws, seen.record.detail.branch);
          if ("refused" in kept) return { outcome: "refused", path: ws, reason: "keep-branch", message: kept.refused, paths: [] };
          keptBranch = kept.kept;
        }
        const alsoReached = keptBranch === null ? [] : [keptBranch.commit];
        const unpushed = await this.unpushedCommits(ws, seen.record.detail.baseCommit, alsoReached);
        const { merged, left, note } = await this.mergedRefs(ws, handle.cardId, unpushed);
        if (left.length > 0) {
          const total = left.reduce((n, u) => n + u.count, 0);
          const listed = left.map((u) => `${u.ref} (${u.count})`).join(", ");
          return {
            outcome: "refused",
            path: ws,
            reason: "unpushed",
            message:
              `workspace ${ws} has ${total} unpushed commit(s) on ${listed}; ` +
              `push them, or reset the workspace and delete the refs that hold them, then tear it down again${note}`,
            paths: [],
          };
        }
        fs.rmSync(ws, { recursive: true, force: true });
        deleteRecord(this.base, handle.cardId);
        return {
          outcome: "removed",
          path: ws,
          kept: [],
          ...(keptBranch === null ? {} : { keptBranch }),
          ...(merged.length === 0 ? {} : { merged }),
          ...(ignored.length === 0 ? {} : { ignored }),
        };
      }

      deleteRecord(this.base, handle.cardId);
      return { outcome: "removed", path: ws, kept: [] };
    });
  }

  /**
   * Fetches the clone's `refs/heads/<branch>` into the source checkout under
   * the same name. Called under the workspace lock, right after `checkClone`
   * passed: the fetch runs `git upload-pack` in the clone, which reads the
   * clone's `.git/config`, so it is safe only while that config is the one just
   * checked against the allowlist and nothing holds the card. Plain git in the
   * source, with no `+`: git itself refuses a non-fast-forward and a ref checked
   * out in the source or any of its worktrees. Writes no FETCH_HEAD, no tags and
   * nothing else in the source; contacts no remote.
   */
  private async keepBranch(ws: string, branch: string): Promise<{ kept: KeptBranch } | { refused: string }> {
    const tip = await resolveCommit(this.clone, ws, `refs/heads/${branch}`, true);
    if (tip === null) {
      return {
        refused: `workspace ${ws} has no branch ${branch} to keep in ${this.checkout}; check the card's work out on ${branch}, then tear it down again`,
      };
    }
    const ref = `refs/heads/${branch}`;
    // Not --quiet: with it, git says nothing at all about a ref it rejects as a
    // non-fast-forward, and the refusal carries git's own words.
    const fetched = await runGit(this.source, this.checkout, [
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      ws,
      `refs/heads/${branch}:${ref}`,
    ]);
    if (fetched.code !== 0) {
      const said = oneLine(fetched.stderr.trim() || fetched.stdout.trim() || "(no output)");
      return {
        refused:
          `workspace ${ws}: its branch ${branch} could not be kept in ${this.checkout} as ${ref}: ${said}; ` +
          `make ${ref} free to take it (not checked out, and holding no commits ${branch} lacks), then tear it down again`,
      };
    }
    const got = await resolveCommit(this.source, this.checkout, ref, true);
    if (got !== tip) {
      return { refused: `workspace ${ws}: ${ref} in ${this.checkout} is at ${got ?? "nothing"} after the fetch, not ${tip}; tear it down again` };
    }
    return { kept: { ref, commit: tip, repo: this.checkout } };
  }

  /**
   * With `push: stage`, pushes the card's branch (`refs/heads/<branch>`, never
   * HEAD) to the provider's URL; null without it. Under the workspace lock:
   * the clone must be `present`, pass `checkClone`, borrow no objects and have
   * the branch. Then plain host git fetches the branch into the relay
   * (`<base>/.nexus-transit/push.git`, made on first use) and pushes it from
   * there with the user's own config and credentials, under the fetch
   * timeout. A push git rejects as a non-fast-forward is tried once more with
   * `--force-with-lease` to `opts.lastPushed`, when that is set and is not the
   * tip; never with a plain force. On success the clone's
   * `refs/remotes/origin/<branch>` is set to the tip, so `teardown` counts it
   * as pushed. Never throws for state, trust, git or the network: those are
   * `failed`. The source checkout is never written; no git runs in the clone
   * under the user's config.
   */
  async push(handle: WorkspaceHandle, opts: PushOptions): Promise<WorkspacePushResult | null> {
    checkHandle(this, handle);
    if (this.pushMode === null) return null;
    const branch = this.branchFor(handle.cardId);
    return withWorkspaceLock(handle.path, async (): Promise<WorkspacePushResult> => {
      let rawUrl: string;
      try {
        rawUrl = await fetchUrlOf(this.source, this.checkout, this.origin, "push");
      } catch (err) {
        return { outcome: "failed", branch, url: "", reason: oneLine(redactUrl(errorMessage(err))) };
      }
      const url = redactUrl(rawUrl);
      const failed = (reason: string): WorkspacePushResult => ({ outcome: "failed", branch, url, reason });
      try {
        const ws = handle.path;
        const seen = await this.inspect(handle);
        if (seen.state !== "present") {
          return failed(`card branch ${JSON.stringify(branch)} was not pushed: its clone ${ws} is ${seen.state} on this host`);
        }
        const untrusted = await this.checkClone(ws);
        if (untrusted !== null) return failed(untrusted);
        const alternates = path.join(ws, ".git", "objects", "info", "alternates");
        if (borrowsObjects(path.join(ws, ".git"))) return failed(`workspace ${ws} borrows objects through ${alternates}; nexus will not push from it`);
        const tip = await resolveCommit(this.clone, ws, `refs/heads/${branch}`, true);
        if (tip === null) return failed(`workspace ${ws} has no branch ${branch} to push`);

        const relay = path.join(recordDir(this.base), PUSH_RELAY);
        const pushed = await withWorkspaceLock(relay, () => this.pushThroughRelay(relay, ws, handle.cardId, branch, tip, rawUrl, url, opts.lastPushed));
        if (pushed.outcome === "pushed") {
          await gitOk(this.clone, ws, ["update-ref", "--no-deref", `refs/remotes/origin/${branch}`, tip]);
        }
        return pushed;
      } catch (err) {
        return failed(`card branch ${JSON.stringify(branch)} could not be pushed to ${url}: ${oneLine(redactUrl(errorMessage(err)))}`);
      }
    });
  }

  /**
   * The relay half of `push`, under the relay's lock: makes the relay when it
   * is not there, fetches the clone's branch into
   * `refs/nexus-transit/push/<cardId>` (right after `checkClone`, as
   * `keepBranch` does), checks it is the tip, pushes it, and deletes that ref
   * whatever happened.
   */
  private async pushThroughRelay(
    relay: string,
    ws: string,
    cardId: string,
    branch: string,
    tip: string,
    rawUrl: string,
    url: string,
    lastPushed: string | null,
  ): Promise<WorkspacePushResult> {
    const failed = (reason: string): WorkspacePushResult => ({ outcome: "failed", branch, url, reason });
    const couldNot = (said: string): WorkspacePushResult =>
      failed(`card branch ${JSON.stringify(branch)} could not be pushed to ${url}: ${oneLine(redactUrl(said))}`);
    if (lstatOrNull(path.join(relay, "HEAD")) === null) {
      fs.mkdirSync(path.dirname(relay), { recursive: true });
      await gitOk(this.source, path.dirname(relay), ["init", "--bare", "--quiet", relay]);
    }
    const relayRef = `${PUSH_RELAY_REF_PREFIX}${cardId}`;
    try {
      const shallow = lstatOrNull(path.join(ws, ".git", "shallow")) !== null ? ["--update-shallow"] : [];
      const fetched = await runGit(this.source, relay, [
        "-c",
        "gc.auto=0",
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        ...shallow,
        ws,
        `+refs/heads/${branch}:${relayRef}`,
      ]);
      if (fetched.code !== 0) return couldNot(fetched.stderr.trim() || fetched.stdout.trim() || `git fetch exited ${fetched.code}`);
      const got = await resolveCommit(this.source, relay, relayRef, true);
      if (got !== tip) return couldNot(`the relay ${relay} holds ${got ?? "nothing"} for it after the fetch, not ${tip}`);

      const first = await this.pushGit(relay, ["push", "--porcelain", "--no-verify", rawUrl, `${tip}:refs/heads/${branch}`]);
      if ("error" in first) return couldNot(first.error);
      if (first.code === 0) return { outcome: "pushed", branch, url, commit: tip, forced: false, unchanged: porcelainFlag(first.stdout, branch) === "=" };
      if (!rejectedNonFastForward(first.stdout, branch)) return couldNot(first.stderr.trim() || first.stdout.trim() || `git push exited ${first.code}`);

      const notWhere = failed(
        `card branch ${JSON.stringify(branch)} on ${url} is not where this board last pushed it ` +
          `(${lastPushed === null ? "never pushed" : lastPushed.slice(0, 12)}), and ${tip.slice(0, 12)} does not build on it; ` +
          `push or delete that branch there yourself`,
      );
      if (lastPushed === null || lastPushed === tip) return notWhere;
      const leased = await this.pushGit(relay, [
        "push",
        "--porcelain",
        "--no-verify",
        `--force-with-lease=refs/heads/${branch}:${lastPushed}`,
        rawUrl,
        `${tip}:refs/heads/${branch}`,
      ]);
      if ("error" in leased) return couldNot(leased.error);
      if (leased.code === 0) return { outcome: "pushed", branch, url, commit: tip, forced: true, unchanged: false };
      if (porcelainFlag(leased.stdout, branch) === "!") return notWhere;
      return couldNot(leased.stderr.trim() || leased.stdout.trim() || `git push exited ${leased.code}`);
    } finally {
      await runGit(this.source, relay, ["update-ref", "-d", relayRef]).catch(() => undefined);
    }
  }

  /** `git push` from the relay: plain host git under the fetch timeout; a timeout or a git that cannot run is `error`. */
  private async pushGit(relay: string, args: readonly string[]): Promise<GitResult | { error: string }> {
    try {
      return await runGit({ ...this.source, timeoutMs: this.fetchTimeoutMs }, relay, args);
    } catch (err) {
      if (err instanceof GitTimeoutError) return { error: `git did not finish in ${err.timeoutMs / 1000} s` };
      return { error: errorMessage(err) };
    }
  }

  /** Where a merge queue keeps its own repositories, and origin's URLs as the source checkout gives them. */
  async queueRemote(): Promise<{ dir: string; fetchUrl: string; pushUrl: string }> {
    return {
      dir: recordDir(this.base),
      fetchUrl: await fetchUrlOf(this.source, this.checkout, this.origin),
      pushUrl: await fetchUrlOf(this.source, this.checkout, this.origin, "push"),
    };
  }

  /** Fetches the card's branch from its clone into `repo`, a repository transit owns, as `ref`; returns its tip. */
  async exportBranch(handle: WorkspaceHandle, repo: string, ref: string): Promise<string> {
    checkHandle(this, handle);
    const branch = this.branchFor(handle.cardId);
    return withWorkspaceLock(handle.path, async (): Promise<string> => {
      const ws = handle.path;
      const seen = await this.inspect(handle);
      if (seen.state === "foreign") throw this.foreignError(handle, seen.mismatch);
      if (seen.state !== "present") throw this.notPresent(handle, seen.state);
      const untrusted = await this.checkClone(ws);
      if (untrusted !== null) throw new WorkspaceError("untrusted", untrusted, ws);
      if (borrowsObjects(path.join(ws, ".git"))) throw new WorkspaceError("untrusted", `workspace ${ws} borrows objects; nexus will not fetch from it`, ws);
      const shallow = lstatOrNull(path.join(ws, ".git", "shallow")) !== null ? ["--update-shallow"] : [];
      await gitOk(this.source, repo, ["-c", "gc.auto=0", "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", ...shallow, ws, `+refs/heads/${branch}:${ref}`]);
      const tip = await resolveCommit(this.source, repo, ref, true);
      if (tip === null) throw new WorkspaceError("provider-failed", `workspace ${ws} has no branch ${branch}`, ws);
      return tip;
    });
  }

  /** Fetches `repo`'s `from` ref into the card's clone as `to`, so the work there can merge it. */
  async importRef(handle: WorkspaceHandle, repo: string, from: string, to: string): Promise<void> {
    checkHandle(this, handle);
    await withWorkspaceLock(handle.path, async (): Promise<void> => {
      const untrusted = await this.checkClone(handle.path);
      if (untrusted !== null) throw new WorkspaceError("untrusted", untrusted, handle.path);
      await gitOk(this.clone, handle.path, [...FETCH_ARGS, repo, `+${from}:${to}`]);
    });
  }

  /**
   * Copies the board's files into the clone (src/transit/workspace/boardFiles.ts)
   * under the workspace lock, after the trust check, running git only through
   * the hardened context.
   */
  async refreshBoardFiles(handle: WorkspaceHandle, files: readonly BoardFileCopy[]): Promise<BoardFilesResult> {
    checkHandle(this, handle);
    return withWorkspaceLock(handle.path, async (): Promise<BoardFilesResult> => {
      const seen = await this.inspect(handle);
      if (seen.state === "foreign") throw this.foreignError(handle, seen.mismatch);
      if (seen.state !== "present") throw this.notPresent(handle, seen.state);
      const ws = handle.path;
      const untrusted = await this.checkClone(ws);
      if (untrusted !== null) return { outcome: "refused", reason: "untrusted", message: untrusted };
      if (files.length === 0) return { outcome: "refreshed", files: [], unchanged: 0 };
      return refreshBoardFilesIn(ws, files, async (tos) => {
        const tracked = await trackedPaths(this.clone, ws, tos);
        return tracked.length === 0 ? null : trackedBoardFileMessage(ws, tracked);
      });
    });
  }

  /**
   * Commits the files at `relPaths` on the card's branch, and only those
   * (`git commit -- <paths>`, so other staged changes stay staged). Under the
   * workspace lock and the hardened context, after `checkClone`, with HEAD on
   * the card's branch. Paths that are not relative, contain a `..` segment,
   * point into `.git`, or do not name a regular file are left out. With a
   * commit identity, commits as its author with its trailer added to the
   * message (`withTrailer`); without one and with no `user.name` or
   * `user.email` in the clone, commits as `nexus transit
   * <transit@nexus.invalid>`. A refusal is a result, never a throw.
   */
  async commitFiles(handle: WorkspaceHandle, relPaths: readonly string[], message: string): Promise<WorkspaceCommitResult> {
    checkHandle(this, handle);
    const branch = this.branchFor(handle.cardId);
    return withWorkspaceLock(handle.path, async (): Promise<WorkspaceCommitResult> => {
      const ws = handle.path;
      try {
        const seen = await this.inspect(handle);
        if (seen.state !== "present") return { outcome: "refused", reason: `workspace ${ws} is ${seen.state}; nothing was committed` };
        const untrusted = await this.checkClone(ws);
        if (untrusted !== null) return { outcome: "refused", reason: untrusted };
        const head = await runGit(this.clone, ws, ["symbolic-ref", "-q", "HEAD"]);
        if (head.code !== 0 || head.stdout.trim() !== `refs/heads/${branch}`) {
          return { outcome: "refused", reason: `HEAD is not on ${branch} in workspace ${ws}; nothing was committed` };
        }
        const paths = [...new Set(relPaths.filter((rel) => committablePath(ws, rel)))].sort(byName);
        if (paths.length === 0) return { outcome: "unchanged" };
        await gitOk(this.clone, ws, ["add", "-f", "--", ...paths]);
        const staged = await runGit(this.clone, ws, ["diff", "--cached", "--quiet", "--", ...paths]);
        if (staged.code === 0) return { outcome: "unchanged" };
        if (staged.code !== 1) throw gitFailed(this.clone, ws, ["diff", "--cached", "--quiet", "--", ...paths], staged);
        const env: NodeJS.ProcessEnv = { ...(this.clone.env ?? process.env) };
        const identity = this.commitIdentity;
        let text = message;
        if (identity !== null) {
          Object.assign(env, personEnv(identity.author));
          if (identity.trailer !== null) text = withTrailer(message, identity.trailer);
        } else {
          if ((await runGit(this.clone, ws, ["config", "--get", "user.name"])).code !== 0) {
            env.GIT_AUTHOR_NAME = FALLBACK_IDENTITY.name;
            env.GIT_COMMITTER_NAME = FALLBACK_IDENTITY.name;
          }
          if ((await runGit(this.clone, ws, ["config", "--get", "user.email"])).code !== 0) {
            env.GIT_AUTHOR_EMAIL = FALLBACK_IDENTITY.email;
            env.GIT_COMMITTER_EMAIL = FALLBACK_IDENTITY.email;
          }
        }
        await gitOk({ ...this.clone, env }, ws, ["-c", "commit.gpgsign=false", "commit", "--no-verify", "--quiet", "-m", text, "--", ...paths]);
        const commit = (await gitOk(this.clone, ws, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
        return { outcome: "committed", commit, paths };
      } catch (err) {
        return { outcome: "refused", reason: oneLine(errorMessage(err)) };
      }
    });
  }

  /**
   * Makes every commit on the card's branch that is not yet on the remote
   * carry the board's identity: author and committer its author, and its
   * trailer in the message (`commitConforms`). Null without an identity.
   *
   * Under the workspace lock. A clone that is not `present`, or has no card
   * branch, is `unchanged`; one `checkClone` refuses is `skipped`. The
   * candidates are the branch's commits reachable from neither the recorded
   * base nor any `refs/remotes/*` (`git rev-list --topo-order --reverse`),
   * read with `git cat-file commit`. With some not conforming, HEAD must be on
   * the branch (else `skipped`), and the remote's card branch is read with
   * plain host git (`git ls-remote`, in the record directory, never in the
   * clone, under the fetch timeout): its tip, when the clone holds it, is
   * excluded too, so a commit a capsule pushed itself during the run is never
   * rewritten. A remote that cannot be read is `skipped` and nothing changes;
   * a checkout with no origin at all skips that read.
   *
   * The rest are made again parents first with `git commit-tree`: the same
   * tree, parents mapped to their new names, the identity's author as author
   * and committer, each commit's own author and committer dates, and its
   * message with the trailer added. Headers other than tree, parent, author,
   * committer and the message (`gpgsig`, `encoding`, `mergetag`, …) are not
   * kept. A commit that conforms and whose parents did not change keeps its
   * name, so the same input always gives the same names. Last, the branch
   * moves to the new tip (`git update-ref` against the old one); the working
   * tree, the index and untracked files are never touched. Any failure is
   * `skipped` with the error on one line, never a throw.
   */
  async applyCommitIdentity(handle: WorkspaceHandle): Promise<CommitIdentityResult | null> {
    checkHandle(this, handle);
    const identity = this.commitIdentity;
    if (identity === null) return null;
    const branch = this.branchFor(handle.cardId);
    const unchanged: CommitIdentityResult = { outcome: "unchanged", branch };
    const skipped = (pending: number, reason: string): CommitIdentityResult => ({ outcome: "skipped", branch, pending, reason });
    return withWorkspaceLock(handle.path, async (): Promise<CommitIdentityResult> => {
      const ws = handle.path;
      let pending = 0;
      try {
        const seen = await this.inspect(handle);
        if (seen.state !== "present") return unchanged;
        const untrusted = await this.checkClone(ws);
        if (untrusted !== null) return skipped(0, untrusted);
        const tip = await resolveCommit(this.clone, ws, `refs/heads/${branch}`, true);
        if (tip === null) return unchanged;
        const reached = [seen.record.detail.baseCommit].filter((c): c is string => typeof c === "string" && c !== "");

        let candidates = await this.identityCandidates(ws, tip, reached);
        pending = candidates.filter((c) => !commitConforms(c, identity)).length;
        if (pending === 0) return unchanged;
        const head = await runGit(this.clone, ws, ["symbolic-ref", "-q", "HEAD"]);
        if (head.code !== 0 || head.stdout.trim() !== `refs/heads/${branch}`) return skipped(pending, `HEAD is not on ${branch}`);

        let rawUrl: string | null = null;
        try {
          rawUrl = await fetchUrlOf(this.source, this.checkout, this.origin, "push");
        } catch (err) {
          // No origin at all: nothing of the card's can be on a remote yet.
          if (!(err instanceof WorkspaceError && err.reason === "invalid-config")) throw err;
        }
        if (rawUrl !== null) {
          const read = await this.remoteCardTip(rawUrl, branch);
          if ("failure" in read) return skipped(pending, `the card branch on ${redactUrl(rawUrl)} could not be read: ${read.failure}`);
          if (read.commit !== null && (await resolveCommit(this.clone, ws, read.commit)) === read.commit) {
            candidates = await this.identityCandidates(ws, tip, [...reached, read.commit]);
            pending = candidates.filter((c) => !commitConforms(c, identity)).length;
            if (pending === 0) return unchanged;
          }
        }

        const renamed = new Map<string, string>();
        let rewritten = 0;
        const scratch = fs.mkdtempSync(path.join(recordDir(this.base), `${handle.cardId}.identity-`));
        try {
          const messageFile = path.join(scratch, "message");
          for (const c of candidates) {
            const parents = c.parents.map((p) => renamed.get(p) ?? p);
            if (parents.every((p, i) => p === c.parents[i]) && commitConforms(c, identity)) continue;
            fs.writeFileSync(messageFile, identity.trailer === null ? c.message : withTrailer(c.message, identity.trailer));
            const env: NodeJS.ProcessEnv = {
              ...(this.clone.env ?? process.env),
              ...personEnv(identity.author),
              GIT_AUTHOR_DATE: `@${c.author.date}`,
              GIT_COMMITTER_DATE: `@${c.committer.date}`,
            };
            const made = (
              await gitOk({ ...this.clone, env }, ws, [
                "-c",
                "commit.gpgsign=false",
                "commit-tree",
                c.tree,
                ...parents.flatMap((p) => ["-p", p]),
                "-F",
                messageFile,
              ])
            ).trim();
            if (made !== c.id) {
              renamed.set(c.id, made);
              rewritten += 1;
            }
          }
        } finally {
          fs.rmSync(scratch, { recursive: true, force: true });
        }
        const to = renamed.get(tip) ?? tip;
        if (to === tip) return unchanged;
        await gitOk(this.clone, ws, ["update-ref", "-m", "nexus transit: commit identity", `refs/heads/${branch}`, to, tip]);
        return { outcome: "rewritten", branch, from: tip, to, rewritten };
      } catch (err) {
        return skipped(pending, oneLine(redactUrl(errorMessage(err))));
      }
    });
  }

  /** The commits of `tip` reachable from none of `reached` nor any `refs/remotes/*`, parents first, each read with `git cat-file commit`. */
  private async identityCandidates(ws: string, tip: string, reached: readonly string[]): Promise<ParsedCommit[]> {
    const ids = (await gitOk(this.clone, ws, ["rev-list", "--topo-order", "--reverse", tip, "--not", ...reached, "--remotes"]))
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "");
    const out: ParsedCommit[] = [];
    for (const id of ids) out.push(parseCommitObject(id, await gitOk(this.clone, ws, ["cat-file", "commit", id])));
    return out;
  }

  /**
   * The remote's `refs/heads/<branch>` as plain host git reads it now (`git
   * ls-remote`, run in the record directory, under the fetch timeout): its
   * commit, null when the remote has no such branch, or why it could not be
   * read, on one line with credentials redacted.
   */
  private async remoteCardTip(rawUrl: string, branch: string): Promise<{ commit: string | null } | { failure: string }> {
    const ref = `refs/heads/${branch}`;
    let listed: GitResult;
    try {
      listed = await runGit({ ...this.source, timeoutMs: this.fetchTimeoutMs }, recordDir(this.base), ["ls-remote", rawUrl, ref]);
    } catch (err) {
      if (err instanceof GitTimeoutError) return { failure: `git did not finish in ${err.timeoutMs / 1000} s` };
      return { failure: oneLine(redactUrl(errorMessage(err))) };
    }
    if (listed.code !== 0) {
      return { failure: oneLine(redactUrl(listed.stderr.trim() || listed.stdout.trim() || `git ls-remote exited ${listed.code}`)) };
    }
    for (const line of listed.stdout.split("\n")) {
      const [id, name] = line.split("\t");
      if (name?.trim() === ref && id !== undefined && FULL_OBJECT.test(id.trim())) return { commit: id.trim() };
    }
    return { commit: null };
  }

  /**
   * A new clone's `user.name` and `user.email` (in the staging directory, plain
   * git): the board's author with a commit identity, else the checkout's own,
   * key by key, when set.
   */
  private async writeIdentity(staging: string): Promise<void> {
    const identity = this.commitIdentity;
    if (identity !== null) {
      await gitOk(this.source, staging, ["config", "--local", "user.name", identity.author.name]);
      await gitOk(this.source, staging, ["config", "--local", "user.email", identity.author.email]);
      return;
    }
    for (const key of IDENTITY_KEYS) {
      const value = await runGit(this.source, this.checkout, ["config", "--get", key]);
      if (value.code === 0) await gitOk(this.source, staging, ["config", "--local", key, value.stdout.replace(/\n$/, "")]);
    }
  }

  /**
   * With a commit identity, sets a `present` clone's `user.name` and
   * `user.email` to its author, through the hardened context, once
   * `checkClone` passes; a refused clone is left untouched. Under the
   * workspace lock.
   */
  private async configureIdentity(ws: string): Promise<void> {
    const identity = this.commitIdentity;
    if (identity === null) return;
    if ((await this.checkClone(ws)) !== null) return;
    await gitOk(this.clone, ws, ["config", "--local", "user.name", identity.author.name]);
    await gitOk(this.clone, ws, ["config", "--local", "user.email", identity.author.email]);
  }

  /**
   * Every ref in the clone holding commits found in no remote-tracking ref and
   * not reachable from the base: a detached HEAD, each local branch, tag, note
   * and other ref (a tag the source holds at the same object left out, and
   * entry snapshots under `SNAPSHOT_REF_PREFIX` skipped), and the stash,
   * counted by its entries. `alsoReached` are more commits whose history counts
   * as safe (a tip kept in the source checkout). Branches are named short,
   * every other ref in full; sorted by name, counts above zero only.
   */
  private async unpushedCommits(ws: string, baseCommit: string, alsoReached: readonly string[] = []): Promise<Unpushed[]> {
    const refs: string[] = [];
    if ((await runGit(this.clone, ws, ["symbolic-ref", "-q", "HEAD"])).code !== 0) refs.push("HEAD");
    const cloneTags = await this.tagObjects(this.clone, ws);
    const sourceTags = await this.tagObjects(this.source, this.checkout);
    for (const ref of (await gitOk(this.clone, ws, ["for-each-ref", "--format=%(refname)"])).split("\n")) {
      if (ref === "" || ref.startsWith("refs/remotes/") || ref === "refs/stash") continue;
      // Entry snapshots are nexus's own record of a stage's starting point, deleted with the clone.
      if (ref.startsWith(SNAPSHOT_REF_PREFIX)) continue;
      if (ref.startsWith("refs/tags/") && sourceTags.has(ref) && sourceTags.get(ref) === cloneTags.get(ref)) continue;
      refs.push(ref);
    }

    const found: Unpushed[] = [];
    for (const ref of refs) {
      const sha = await resolveCommit(this.clone, ws, ref, ref.startsWith("refs/"));
      if (sha === null) continue;
      const n = Number((await gitOk(this.clone, ws, ["rev-list", "--count", sha, "--not", "--remotes", baseCommit, ...alsoReached])).trim());
      if (n > 0) found.push({ ref: ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref, full: ref, sha, count: n });
    }
    if ((await resolveCommit(this.clone, ws, "refs/stash", true)) !== null) {
      const entries = (await gitOk(this.clone, ws, ["log", "--walk-reflogs", "--format=%H", "refs/stash"]))
        .split("\n")
        .filter((line) => line.trim() !== "").length;
      found.push({ ref: "refs/stash", full: "refs/stash", sha: null, count: Math.max(entries, 1) });
    }
    return found.sort((a, b) => byName(a.ref, b.ref));
  }

  /**
   * Of `unpushed`, the refs the trunk already holds (`merged`) and the rest
   * (`left`). The trunk is `start_point`'s tip, fetched into the clone as
   * `startPointTip` fetches it (`fetchStartPoint`), and only when some ref
   * other than the stash is unpushed. A ref is merged when merging it into
   * that tip changes nothing: `git merge-tree --write-tree <tip> <ref>` exits
   * 0 and prints the tip's own tree. A conflict, a git without
   * `--write-tree`, a missing merge base or any other failure leaves it in
   * `left`; the stash is never merged. When the tip cannot be read, every ref
   * is left and `note` says why, ready to end a refusal's message.
   */
  private async mergedRefs(
    ws: string,
    cardId: string,
    unpushed: readonly Unpushed[],
  ): Promise<{ merged: TeardownMerged[]; left: Unpushed[]; note: string }> {
    if (!unpushed.some((u) => u.sha !== null)) return { merged: [], left: [...unpushed], note: "" };
    const tip = await this.fetchStartPoint(ws, cardId);
    if ("failed" in tip) {
      return { merged: [], left: [...unpushed], note: `; ${this.startPoint} could not be read from ${tip.from} to look for a merge: ${tip.why}` };
    }
    const tree = await runGit(this.clone, ws, ["rev-parse", "--verify", "--quiet", `${tip.commit}^{tree}`]);
    const trunkTree = tree.code === 0 ? tree.stdout.trim() : null;
    const merged: TeardownMerged[] = [];
    const left: Unpushed[] = [];
    for (const u of unpushed) {
      let isMerged = false;
      if (u.sha !== null && trunkTree !== null) {
        try {
          const result = await runGit(this.clone, ws, ["merge-tree", "--write-tree", tip.commit, u.sha]);
          isMerged = result.code === 0 && result.stdout.split("\n")[0].trim() === trunkTree;
        } catch {
          isMerged = false;
        }
      }
      if (isMerged) merged.push({ ref: u.ref, commits: u.count, target: tip.commit, source: tip.source });
      else left.push(u);
    }
    return { merged, left, note: "" };
  }

  /**
   * The clone's uncommitted paths that keep it (`changed`): every changed
   * tracked path, and every untracked path `.gitignore` does not ignore and
   * no `ignore_untracked` pattern matches; and the untracked paths the
   * patterns let go (`ignored`). Both sorted. Without patterns, `changed` is
   * exactly `git status`'s list. Runs only `status` and `ls-files`.
   */
  private async uncommitted(ws: string): Promise<{ changed: string[]; ignored: string[] }> {
    const status = await gitOk(this.clone, ws, STATUS_ARGS);
    if (this.ignoreUntracked.length === 0) return { changed: sortedPaths(parseStatusPaths(status)), ignored: [] };
    const tracked = parseStatusEntries(status)
      .filter((e) => e.xy !== "??")
      .map((e) => e.path);
    const untracked = splitNul(await gitOk(this.clone, ws, ["ls-files", "-z", "--others", "--exclude-standard"]));
    const excludes = this.ignoreUntracked.flatMap((pattern) => ["-x", pattern]);
    const kept = new Set(splitNul(await gitOk(this.clone, ws, ["ls-files", "-z", "--others", "--exclude-standard", ...excludes])));
    return { changed: sortedPaths([...tracked, ...kept]), ignored: sortedPaths(untracked.filter((p) => !kept.has(p))) };
  }

  /** Each tag in the repository at `dir` and the object it names. */
  private async tagObjects(git: GitCtx, dir: string): Promise<Map<string, string>> {
    const tags = new Map<string, string>();
    for (const line of (await gitOk(git, dir, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/tags"])).split("\n")) {
      const [ref, object] = line.split("\0");
      if (ref !== undefined && ref !== "" && object !== undefined) tags.set(ref, object);
    }
    return tags;
  }

  /**
   * Null when nexus may run git in the clone at `ws`, else why not: its
   * `.git/config` sets a key outside `CLONE_CONFIG_ALLOWED`, or it holds a
   * populated submodule. Reads the config without includes and changes nothing.
   */
  private async checkClone(ws: string): Promise<string | null> {
    const listed = await gitOk(this.clone, ws, [
      "config",
      "--file",
      path.join(ws, ".git", "config"),
      "--no-includes",
      "--null",
      "--name-only",
      "--list",
    ]);
    const names = listed
      .split("\0")
      .map((name) => name.trim())
      .filter((name) => name !== "");
    const refused = [...new Set(names.filter((name) => !configAllowed(name)))].sort(byName);
    if (refused.length > 0) {
      return (
        `workspace ${ws} has git config nexus will not run git under: ${refused.join(", ")}; ` +
        `${path.join(ws, ".git", "config")} can be written from inside the capsule, and keys outside the git-clone ` +
        `allowlist can make git run commands on this machine; remove them, then try again`
      );
    }

    const populated = await populatedSubmodules(this.clone, ws);
    if (populated.length > 0) return populatedSubmoduleMessage(ws, populated, "clone");
    return null;
  }

  /**
   * `absent` → a new clone with its record: from `start_point`, or with
   * `startFrom` from where its ref is now in the source checkout (which may
   * not be `startFrom.commit` if a person moved it). A ref that names nothing
   * now throws before anything is written.
   */
  private async create(handle: WorkspaceHandle, startFrom: KeptBranch | null, restoreFrom: string | null): Promise<Restored | null> {
    if (startFrom !== null) {
      const resolveBase = async (): Promise<string> => {
        const sha = await resolveCommit(this.source, this.checkout, startFrom.ref, true);
        if (sha !== null) return sha;
        const { ref, commit } = startFrom;
        throw new WorkspaceError(
          "provider-failed",
          `card ${handle.cardId}'s work was kept on ${ref} in ${this.checkout} at ${commit} when its clone was torn down, ` +
            `and ${ref} names no commit there now; create it again (git -C ${this.checkout} update-ref ${ref} ${commit}) ` +
            `to go on from that work, then try again`,
          handle.path,
        );
      };
      return this.createFrom(handle, restoreFrom === null ? await resolveBase() : null, startFrom.ref, null, restoreFrom, resolveBase);
    }
    if (this.fetch) {
      const url = await fetchUrlOf(this.source, this.checkout, this.origin);
      return this.createFrom(handle, null, this.startPoint, { url, ref: this.fetchRef, startPoint: this.startPoint }, restoreFrom, null);
    }
    const resolveBase = async (): Promise<string> => {
      const sha = await resolveCommit(this.source, this.checkout, this.startPoint);
      if (sha !== null) return sha;
      throw new WorkspaceError(
        "invalid-config",
        `git-clone config key "start_point": ${JSON.stringify(this.startPoint)} no longer names a commit in ${this.checkout}`,
      );
    };
    return this.createFrom(handle, restoreFrom === null ? await resolveBase() : null, this.startPoint, null, restoreFrom, resolveBase);
  }

  /**
   * The clone and its record from `sha`, which `startPoint` named in the source
   * checkout; or, with `fetch` (and `sha` null), from what that fetch gets; or,
   * with `restoreFrom` and `sha` null, from the card's branch on origin when
   * origin has it, else from what `resolveBase` names.
   */
  private async createFrom(
    handle: WorkspaceHandle,
    sha: string | null,
    startPoint: string,
    fetch: FetchSpec | null,
    restoreFrom: string | null,
    resolveBase: (() => Promise<string>) | null,
  ): Promise<Restored | null> {
    const plan: ClonePlan = {
      branch: this.branchFor(handle.cardId),
      baseCommit: sha,
      origin: this.origin,
      depth: this.depth,
      fetch,
      restoreFrom,
      resolveBase: sha === null ? resolveBase : null,
    };
    return this.cloneInto(handle, plan, ({ origin, baseCommit, fetchedRef }) => ({
      version: 1,
      kind: this.kind,
      cardId: handle.cardId,
      path: handle.path,
      provisionedBy: handle.stage,
      provisionedAt: this.clock(),
      detail: {
        repo: this.checkout,
        branch: plan.branch,
        baseCommit,
        startPoint,
        origin,
        ...(plan.depth === null ? {} : { depth: String(plan.depth) }),
        ...(fetch === null || fetchedRef === null ? {} : { fetchedFrom: fetch.url, fetchedRef }),
      },
    }));
  }

  /**
   * `fetch: every_run`: a new clone from `start_point` fetched from origin, as
   * `create` makes one with `fetch`, its record marked `everyRun`. The clone is
   * built in the staging directory first; only once it is whole does the old
   * directory (`replace`, a `present` clone) go and the new one take its place.
   * No git runs in the old clone. A fetch that fails throws `fetch-failed` and
   * leaves the old clone and its record as they were.
   */
  private async startOver(handle: WorkspaceHandle, old: WorkspaceRecord | null, replace: boolean): Promise<ProvisionResult> {
    const url = await fetchUrlOf(this.source, this.checkout, this.origin);
    const fetch: FetchSpec = { url, ref: this.fetchRef, startPoint: this.startPoint };
    const plan: ClonePlan = {
      branch: this.branchFor(handle.cardId),
      baseCommit: null,
      origin: this.origin,
      depth: this.depth,
      fetch,
      restoreFrom: null,
      resolveBase: null,
    };
    let made: CloneMade | null = null;
    await this.cloneInto(
      handle,
      plan,
      (m) => {
        made = m;
        return {
          version: 1,
          kind: this.kind,
          cardId: handle.cardId,
          path: handle.path,
          provisionedBy: handle.stage,
          provisionedAt: this.clock(),
          detail: {
            repo: this.checkout,
            branch: plan.branch,
            baseCommit: m.baseCommit,
            startPoint: this.startPoint,
            origin: m.origin,
            ...(plan.depth === null ? {} : { depth: String(plan.depth) }),
            ...(m.fetchedRef === null ? {} : { fetchedFrom: url, fetchedRef: m.fetchedRef }),
            everyRun: "true",
          },
        };
      },
      replace,
    );
    const got = made as CloneMade | null;
    if (got === null) throw new WorkspaceError("provider-failed", `git-clone made ${handle.path} and recorded nothing about it`, handle.path);
    return {
      handle,
      created: true,
      startedOver: {
        startPoint: this.startPoint,
        ref: got.fetchedRef ?? this.fetchRef ?? "HEAD",
        url: redactUrl(url),
        commit: got.baseCommit,
        replaced: old?.detail.baseCommit ?? null,
      },
    };
  }

  /**
   * `missing` → the clone again from its record's base, remote and depth; the
   * record is left as it is. A base fetched from origin (`fetchedFrom`) that the
   * checkout lacks is fetched again from the URL the record names.
   */
  private async recreate(handle: WorkspaceHandle, record: WorkspaceRecord, restoreFrom: string | null): Promise<Restored | null> {
    const { branch, baseCommit, origin, depth, fetchedFrom, fetchedRef, startPoint } = record.detail;
    const fetch: FetchSpec | null =
      fetchedFrom === undefined ? null : { url: fetchedFrom, ref: fetchedRef ?? "HEAD", startPoint: startPoint ?? baseCommit };
    const checkBase = async (): Promise<string> => {
      if (fetch === null && (await resolveCommit(this.source, this.checkout, baseCommit)) === null) {
        throw new WorkspaceError(
          "provider-failed",
          `workspace ${handle.path} cannot be made again: its base ${baseCommit} no longer names a commit in ${this.checkout}`,
          handle.path,
        );
      }
      return baseCommit;
    };
    if (restoreFrom === null) await checkBase();
    return this.cloneInto(
      handle,
      {
        branch,
        baseCommit,
        origin: origin ?? null,
        depth: depth === undefined ? null : readDepth(depth),
        fetch,
        restoreFrom,
        resolveBase: restoreFrom === null ? null : checkBase,
      },
      null,
    );
  }

  /**
   * Builds the clone in `<base>/.nexus-transit/<cardId>.staging` and renames it
   * into place last, so a failure part way leaves nothing at the workspace path.
   * With `record`, the record is written just before the rename; any failure
   * removes the staging directory, and the record when this call wrote it.
   * With `plan.restoreFrom`, the card's branch is looked up on origin first;
   * when origin has it, the clone starts at its tip and its record is a new
   * one (`restoredRecord`) whatever `record` says. With `replace`, whatever is
   * at the workspace path is removed just before the rename; a removal or
   * rename that fails puts the previous record back.
   */
  private async cloneInto(
    handle: WorkspaceHandle,
    plan: ClonePlan,
    record: ((made: CloneMade) => WorkspaceRecord) | null,
    replace = false,
  ): Promise<Restored | null> {
    let restored: Restored | null = null;
    const records = recordDir(this.base);
    const staging = path.join(records, `${handle.cardId}.staging`);
    fs.mkdirSync(records, { recursive: true });
    fs.rmSync(staging, { recursive: true, force: true });
    let wroteRecord = false;
    try {
      // A plain path clones locally, copying or hardlinking objects, but copies
      // the source's own alternates with them; a file URL copies every object
      // the clone needs. A shallow clone needs the URL too, as git ignores
      // --depth for a local path.
      const url = pathToFileURL(this.checkout).href;
      const cloneArgs =
        plan.depth !== null
          ? ["clone", "--no-checkout", "--quiet", "--depth", String(plan.depth), url, staging]
          : borrowsObjects(this.commonDir)
            ? ["clone", "--no-checkout", "--quiet", url, staging]
            : ["clone", "--no-checkout", "--quiet", this.checkout, staging];
      await gitOk(this.source, this.checkout, cloneArgs);
      const depthArgs = plan.depth === null ? [] : ["--depth", String(plan.depth)];
      let baseCommit: string;
      let fetchedRef: string | null = null;
      if (plan.restoreFrom !== null) restored = await this.restoreCardBranch(handle, staging, plan.branch, plan.restoreFrom, depthArgs);
      if (restored !== null) {
        baseCommit = restored.commit;
        fetchedRef = restored.ref;
      } else if (plan.baseCommit === null && plan.fetch !== null) {
        ({ baseCommit, fetchedRef } = await this.fetchStart(handle, staging, plan.fetch, depthArgs));
      } else {
        baseCommit = plan.resolveBase !== null ? await plan.resolveBase() : plan.baseCommit!;
        if ((await resolveCommit(this.source, staging, baseCommit)) === null) {
          if (plan.fetch !== null && (await resolveCommit(this.source, this.checkout, baseCommit)) === null) {
            await this.fetchBase(handle, staging, plan.fetch, baseCommit, depthArgs);
          } else {
            await gitOk(this.source, staging, ["fetch", "--quiet", ...depthArgs, "origin", baseCommit]);
          }
        }
        if (plan.fetch !== null) await this.pointOriginAt(staging, plan.fetch.ref ?? "HEAD", baseCommit);
      }
      const alternates = path.join(staging, ".git", "objects", "info", "alternates");
      if (lstatOrNull(alternates) !== null) {
        throw new WorkspaceError(
          "provider-failed",
          `git-clone could not make ${handle.path} without alternates: ${alternates} exists after cloning ${this.checkout}`,
          handle.path,
        );
      }
      await gitOk(this.source, staging, ["checkout", "--quiet", "--no-track", "-b", plan.branch, baseCommit]);

      let origin = plan.origin;
      if (origin === null) {
        const sourceOrigin = await runGit(this.source, this.checkout, ["remote", "get-url", "origin"]);
        if (sourceOrigin.code === 0 && sourceOrigin.stdout.trim() !== "") origin = sourceOrigin.stdout.trim();
      }
      if (origin !== null) await gitOk(this.source, staging, ["remote", "set-url", "origin", origin]);

      await this.writeIdentity(staging);

      if (restored !== null || record !== null) {
        const finalOrigin = (await gitOk(this.source, staging, ["remote", "get-url", "origin"])).trim();
        const made = { origin: finalOrigin, baseCommit, fetchedRef };
        const previous = readRecord(this.base, handle.cardId);
        writeRecord(this.base, restored !== null ? this.restoredRecord(handle, plan, made, restored) : record!(made));
        // A `missing` clone's record is replaced only by a restore or `every_run`; on failure it goes back as it was.
        wroteRecord = true;
        try {
          if (replace) fs.rmSync(handle.path, { recursive: true, force: true });
          fs.renameSync(staging, handle.path);
        } catch (err) {
          if (previous !== null) {
            writeRecord(this.base, previous);
            wroteRecord = false;
          }
          throw err;
        }
      } else {
        fs.renameSync(staging, handle.path);
      }
    } catch (err) {
      fs.rmSync(staging, { recursive: true, force: true });
      if (wroteRecord) deleteRecord(this.base, handle.cardId);
      throw err;
    }
    return restored;
  }

  /** The record of a clone made from the card's branch on origin: the fetched tip is its base. */
  private restoredRecord(handle: WorkspaceHandle, plan: ClonePlan, made: CloneMade, restored: Restored): WorkspaceRecord {
    return {
      version: 1,
      kind: this.kind,
      cardId: handle.cardId,
      path: handle.path,
      provisionedBy: handle.stage,
      provisionedAt: this.clock(),
      detail: {
        repo: this.checkout,
        branch: plan.branch,
        baseCommit: made.baseCommit,
        startPoint: restored.ref,
        origin: made.origin,
        ...(plan.depth === null ? {} : { depth: String(plan.depth) }),
        fetchedFrom: restored.url,
        fetchedRef: restored.ref,
        restored: "true",
      },
    };
  }

  /**
   * Looks the card's branch up on origin (`git ls-remote`) and, when origin has
   * it, fetches it into `refs/remotes/origin/<branch>` in `staging`; null when
   * origin has no such branch. Plain host git in the staging directory, under
   * the fetch timeout; a lookup or fetch that fails is `fetch-failed`.
   * `origin/HEAD` is left where `git clone` put it.
   */
  private async restoreCardBranch(
    handle: WorkspaceHandle,
    staging: string,
    branch: string,
    url: string,
    depthArgs: readonly string[],
  ): Promise<Restored | null> {
    const ref = `refs/heads/${branch}`;
    const lookup: FetchSpec = {
      url,
      ref,
      startPoint: ref,
      failure: `card branch ${JSON.stringify(branch)} could not be looked up on ${redactUrl(url)}`,
    };
    const listed = await this.fetchGit(staging, lookup, ["ls-remote", url, ref]);
    const found = listed.split("\n").some((line) => /^[0-9a-f]{40}([0-9a-f]{24})?\t/.test(line) && line.slice(line.indexOf("\t") + 1) === ref);
    if (!found) return null;
    const fetch: FetchSpec = { ...lookup, failure: `card branch ${JSON.stringify(branch)} could not be fetched from ${redactUrl(url)}` };
    const tracking = trackingRefOf(ref);
    await this.fetchGit(staging, fetch, [...FETCH_ARGS, ...depthArgs, url, `+${ref}:${tracking}`]);
    const commit = await resolveCommit(this.source, staging, tracking, true);
    if (commit === null) {
      throw new WorkspaceError(
        "provider-failed",
        `git-clone fetched ${ref} from ${redactUrl(url)} into ${staging} as ${tracking}, and ${tracking} names no commit there`,
        handle.path,
      );
    }
    return { url, ref, commit };
  }

  /**
   * A new clone's base from origin: asks origin which branch its HEAD names
   * when `fetch.ref` is null, fetches that ref into its remote-tracking ref in
   * `staging` and points `origin/HEAD` at it. Plain host git in the staging
   * directory, under the fetch timeout; any failure is `fetch-failed`.
   */
  private async fetchStart(
    handle: WorkspaceHandle,
    staging: string,
    fetch: FetchSpec,
    depthArgs: readonly string[],
  ): Promise<{ baseCommit: string; fetchedRef: string }> {
    let ref = fetch.ref;
    if (ref === null) {
      const listed = await this.fetchGit(staging, fetch, ["ls-remote", "--symref", fetch.url, "HEAD"]);
      const symref = /^ref: (refs\/heads\/\S+)\tHEAD$/m.exec(listed);
      if (symref !== null) ref = symref[1];
      else if (/^[0-9a-f]{40}([0-9a-f]{24})?\tHEAD$/m.test(listed)) ref = "HEAD";
      else throw fetchFailed(fetch, "origin answered with no HEAD");
    }
    const tracking = trackingRefOf(ref);
    // `git clone` made origin/HEAD a symbolic ref; fetching into it would move the branch it names.
    if (ref === "HEAD") await runGit(this.source, staging, ["symbolic-ref", "--delete", "-q", ORIGIN_HEAD]);
    await this.fetchGit(staging, fetch, [...FETCH_ARGS, ...depthArgs, fetch.url, `+${ref}:${tracking}`]);
    const baseCommit = await resolveCommit(this.source, staging, tracking, true);
    if (baseCommit === null) {
      throw new WorkspaceError(
        "provider-failed",
        `git-clone fetched ${ref} from ${redactUrl(fetch.url)} into ${staging} as ${tracking}, and ${tracking} names no commit there`,
        handle.path,
      );
    }
    if (ref !== "HEAD") await gitOk(this.source, staging, ["symbolic-ref", ORIGIN_HEAD, tracking]);
    return { baseCommit, fetchedRef: ref };
  }

  /**
   * A recreate's base the checkout lacks, from the URL its record names: origin's
   * ref first, then the commit itself. A fetch that cannot reach origin is
   * `fetch-failed`; a base origin no longer has is `provider-failed`.
   */
  private async fetchBase(
    handle: WorkspaceHandle,
    staging: string,
    fetch: FetchSpec,
    baseCommit: string,
    depthArgs: readonly string[],
  ): Promise<void> {
    const ref = fetch.ref ?? "HEAD";
    if (ref === "HEAD") await runGit(this.source, staging, ["symbolic-ref", "--delete", "-q", ORIGIN_HEAD]);
    await this.fetchGit(staging, fetch, [...FETCH_ARGS, ...depthArgs, fetch.url, `+${ref}:${trackingRefOf(ref)}`]);
    if ((await resolveCommit(this.source, staging, baseCommit)) !== null) return;
    // Origin answered the ref fetch, so a refusal of the commit means origin no longer has it.
    await this.fetchGit(staging, fetch, [...FETCH_ARGS, ...depthArgs, fetch.url, baseCommit], true);
    if ((await resolveCommit(this.source, staging, baseCommit)) === null) {
      throw new WorkspaceError(
        "provider-failed",
        `workspace ${handle.path} cannot be made again: its base ${baseCommit}, fetched from ${redactUrl(fetch.url)}, is no longer there`,
        handle.path,
      );
    }
  }

  /** Points origin's remote-tracking ref for `ref`, and `origin/HEAD`, at `baseCommit` in `staging`. */
  private async pointOriginAt(staging: string, ref: string, baseCommit: string): Promise<void> {
    const tracking = trackingRefOf(ref);
    await gitOk(this.source, staging, ["update-ref", "--no-deref", tracking, baseCommit]);
    if (tracking !== ORIGIN_HEAD) await gitOk(this.source, staging, ["symbolic-ref", ORIGIN_HEAD, tracking]);
  }

  /**
   * Git that contacts origin: plain host git in `staging`, under the fetch
   * timeout. Its stdout; a non-zero exit (unless `exitOk`), a timeout or a git
   * that cannot run throws `fetch-failed` with git's words.
   */
  private async fetchGit(staging: string, fetch: FetchSpec, args: readonly string[], exitOk = false): Promise<string> {
    let result;
    try {
      result = await runGit({ ...this.source, timeoutMs: this.fetchTimeoutMs }, staging, args);
    } catch (err) {
      if (err instanceof GitTimeoutError) throw fetchFailed(fetch, `git did not finish in ${err.timeoutMs / 1000} s`, err);
      throw fetchFailed(fetch, errorMessage(err), err);
    }
    if (result.code !== 0 && !exitOk) {
      throw fetchFailed(fetch, result.stderr.trim() || result.stdout.trim() || `git exited ${result.code} and said nothing`);
    }
    return result.stdout;
  }

  // ── The shelf ──────────────────────────────────────────────────────────

  /** Real path of the shelf: `<base>/.nexus-transit/shelf.git`. */
  shelfStore(): string {
    return path.join(recordDir(this.base), SHELF_STORE);
  }

  /**
   * Real path of the fetch relay a `fetch: true` start-point fetch goes
   * through: `<base>/.nexus-transit/fetch.git`, made on first use. It holds
   * `<FETCH_RELAY_REF_PREFIX><cardId>` only while that card's fetch runs.
   */
  fetchRelay(): string {
    return path.join(recordDir(this.base), FETCH_RELAY);
  }

  private shelfRecordPath(cardId: string): string {
    return path.join(recordDir(this.base), SHELF_RECORDS, `${cardId}.json`);
  }

  /** The shelf record for `cardId`, or null when there is none; one this build cannot read throws `provider-failed`. */
  private readShelfRecord(cardId: string): ShelfRecord | null {
    const file = this.shelfRecordPath(cardId);
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new WorkspaceError("provider-failed", `shelf record ${file} cannot be read: ${errorMessage(err)}`, file, { cause: err });
    }
    const bad = (what: string) => new WorkspaceError("provider-failed", `shelf record ${file} ${what}`, file);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw bad(`is not valid JSON: ${errorMessage(err)}`);
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw bad("is not a JSON object");
    const r = raw as Record<string, unknown>;
    if (r.version !== 1) throw bad(`has version ${JSON.stringify(r.version)}; this build reads version 1`);
    const isMap = (v: unknown): v is Record<string, string> =>
      v !== null && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");
    const rec = r.record as Record<string, unknown> | null;
    if (rec === null || typeof rec !== "object" || rec.version !== 1 || typeof rec.cardId !== "string" || typeof rec.path !== "string" || !isMap(rec.detail)) {
      throw bad(`has no workspace record`);
    }
    if (r.cardId !== cardId || typeof r.head !== "string" || !FULL_OBJECT.test(r.head)) throw bad("does not name this card and its HEAD");
    if (!(r.headRef === null || typeof r.headRef === "string")) throw bad(`has no "headRef"`);
    if (!(r.snapshot === null || (typeof r.snapshot === "string" && FULL_OBJECT.test(r.snapshot)))) throw bad(`has no "snapshot"`);
    if (!isMap(r.refs) || !isMap(r.symrefs)) throw bad(`has no "refs" or "symrefs" map`);
    if (typeof r.shelvedAt !== "number" || typeof r.shallow !== "boolean" || typeof r.onCardBranch !== "boolean") throw bad("is incomplete");
    return {
      version: 1,
      cardId,
      record: rec as unknown as WorkspaceRecord,
      head: r.head,
      headRef: r.headRef,
      onCardBranch: r.onCardBranch,
      snapshot: r.snapshot,
      refs: { ...r.refs },
      symrefs: { ...r.symrefs },
      shallow: r.shallow,
      shelvedAt: r.shelvedAt,
    };
  }

  private writeShelfRecord(shelf: ShelfRecord): void {
    const file = this.shelfRecordPath(shelf.cardId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(shelf, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  /** Makes the shelf (`initBare`) when it is not there. Plain git; no capsule ever has it. */
  private async ensureShelf(store: string): Promise<void> {
    if (lstatOrNull(path.join(store, "HEAD")) !== null) return;
    await this.initBare(store);
  }

  /** `git init --bare` at `dir` with no templates and the checkout's object format, its parent made first. Plain git. */
  private async initBare(dir: string): Promise<void> {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const format = await runGit(this.source, this.checkout, ["rev-parse", "--show-object-format"]);
    const formatArgs = format.code === 0 && format.stdout.trim() !== "" ? [`--object-format=${format.stdout.trim()}`] : [];
    await gitOk(this.source, path.dirname(dir), ["init", "--bare", "--quiet", "--template=", ...formatArgs, dir]);
  }

  /** Deletes every ref the shelf holds under `prefix` (no trailing `/`). Plain git in the shelf, under its lock. */
  private async dropShelfRefs(store: string, prefix: string): Promise<void> {
    if (lstatOrNull(path.join(store, "HEAD")) === null) return;
    for (const ref of (await gitOk(this.source, store, ["for-each-ref", "--format=%(refname)", prefix])).split("\n")) {
      if (ref !== "") await gitOk(this.source, store, ["update-ref", "--no-deref", "-d", ref]);
    }
  }

  /** Forgets the card's shelf entry, refs and record, if it has one. */
  private async dropShelfEntry(cardId: string): Promise<void> {
    if (lstatOrNull(this.shelfRecordPath(cardId)) === null) return;
    const store = this.shelfStore();
    await withWorkspaceLock(store, () => this.dropShelfRefs(store, `${SHELF_REF_PREFIX}${cardId}`));
    fs.rmSync(this.shelfRecordPath(cardId), { force: true });
  }

  /**
   * Shelves the card's clone: every ref of the clone (heads, tags, notes,
   * `refs/remotes/*` with `START_POINT_REF`, entry snapshots), HEAD, and the
   * uncommitted working tree and index (a commit pair as an entry snapshot
   * is, untracked files matching `ignore_untracked` and ignored files left
   * out) go into the shelf under `refs/nexus-transit/shelf/<cardId>/`, its
   * record into `shelf/<cardId>.json`, and only once every saved ref is
   * checked is the clone removed with its record.
   *
   * Under the workspace lock: `absent` or already `shelved` gives `absent`;
   * `foreign` is refused; `missing` forgets the record (`discarded`); with
   * `fetch: every_run` the clone is removed unshelved (`discarded`), as its
   * next run starts over anyway. A present clone is refused, untouched and
   * with nothing written to the shelf, when `checkClone` refuses it
   * (`untrusted`), when its index has unmerged paths (`conflicted`) and when
   * it holds a stash (`stash`). The fetch into the shelf runs plain git in the
   * shelf right after `checkClone`, as the push relay's does. A failure part
   * way removes what this call added to the shelf, keeps the clone, and throws.
   */
  async shelve(handle: WorkspaceHandle): Promise<ShelveResult> {
    checkHandle(this, handle);
    return withWorkspaceLock(handle.path, async (): Promise<ShelveResult> => {
      const seen = await this.inspect(handle);
      const ws = handle.path;
      if (seen.state === "absent" || seen.state === "shelved") return { outcome: "absent", path: ws };
      if (seen.state === "foreign") {
        return { outcome: "refused", path: ws, reason: "foreign", message: seen.mismatch ?? foreignMessage(ws), paths: [] };
      }
      if (seen.state === "missing") {
        deleteRecord(this.base, handle.cardId);
        return { outcome: "discarded", path: ws, why: "missing" };
      }
      if (this.everyRun) {
        fs.rmSync(ws, { recursive: true, force: true });
        deleteRecord(this.base, handle.cardId);
        return { outcome: "discarded", path: ws, why: "every-run" };
      }
      const refused = await this.workRefusal(ws);
      if (refused !== null) return { outcome: "refused", path: ws, ...refused };
      return this.shelveInto(handle, seen.record);
    });
  }

  /**
   * Null when a present clone's work can be shelved or packed as it is, else
   * why not: `checkClone` refuses it (`untrusted`), its index has unmerged
   * paths (`conflicted`), or it holds a stash (`stash`). Changes nothing.
   */
  private async workRefusal(ws: string): Promise<WorkRefusal | null> {
    const untrusted = await this.checkClone(ws);
    if (untrusted !== null) return { reason: "untrusted", message: untrusted, paths: [] };
    const unmerged = await unmergedPaths(this.clone, ws);
    if (unmerged.length > 0) {
      const shown = unmerged.slice(0, DIRTY_LIST_LIMIT).join(", ") + (unmerged.length > DIRTY_LIST_LIMIT ? ", …" : "");
      return {
        reason: "conflicted",
        message: `workspace ${ws} has ${unmerged.length} unmerged path(s) in its index: ${shown}; a shelf cannot keep a merge in progress: finish or abort it there`,
        paths: unmerged,
      };
    }
    if ((await resolveCommit(this.clone, ws, "refs/stash", true)) !== null) {
      return {
        reason: "stash",
        message:
          `workspace ${ws} holds a stash (refs/stash), which a shelf does not keep; ` +
          `apply or drop it (git -C ${ws} stash pop, or git -C ${ws} stash drop)`,
        paths: [],
      };
    }
    return null;
  }

  /**
   * What a present clone's work is, for a shelf or a pack: HEAD's id and the ref it
   * names, the card branch's tip, every ref with its id and the symbolic ones,
   * whether it is shallow, and the uncommitted working tree and index as a
   * commit pair (`snapshot`, null when nothing is uncommitted; ignored files
   * and `ignore_untracked` matches left out). The pair's objects go into the
   * clone's object store; no ref there changes.
   */
  private async workState(ws: string, cardId: string, record: WorkspaceRecord): Promise<CloneWork> {
    const branch = record.detail.branch ?? this.branchFor(cardId);
    const head = (await gitOk(this.clone, ws, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    const symbolic = await runGit(this.clone, ws, ["symbolic-ref", "-q", "HEAD"]);
    const headRef = symbolic.code === 0 ? symbolic.stdout.trim() : null;
    const tip = await resolveCommit(this.clone, ws, `refs/heads/${branch}`, true);
    const { changed, ignored } = await this.uncommitted(ws);
    const snapshot =
      changed.length > 0
        ? await saveWorkingTreePair(this.clone, ws, { subject: `nexus transit: card ${cardId} shelved with uncommitted paths`, leaveOut: ignored })
        : null;
    const refs: Record<string, string> = {};
    const symrefs: Record<string, string> = {};
    for (const line of (await gitOk(this.clone, ws, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)"])).split("\n")) {
      const [ref, id, target] = line.split("\0");
      if (ref === undefined || ref === "" || id === undefined || ref === SHELF_SNAPSHOT_REF) continue;
      refs[ref] = id;
      if (target !== undefined && target !== "") symrefs[ref] = target;
    }
    const shallow = lstatOrNull(path.join(ws, ".git", "shallow")) !== null;
    return { branch, head, headRef, tip, changed, snapshot, refs, symrefs, shallow };
  }

  /**
   * Fetches a present clone's work (`workState`) into the bare repository
   * `store` under `prefix` (`<prefix>/refs/*`, `<prefix>/HEAD`,
   * `<prefix>/snapshot`) and checks every id. Plain git in `store`, right after
   * the caller's `workRefusal`; the clone briefly holds the snapshot under
   * SHELF_SNAPSHOT_REF, set and deleted here. Returns how many refs it saved.
   * A failure throws `provider-failed`; the caller removes what it added.
   */
  private async fetchWorkInto(store: string, ws: string, prefix: string, work: CloneWork, what: string): Promise<number> {
    if (work.snapshot !== null) await gitOk(this.clone, ws, ["update-ref", "--no-deref", SHELF_SNAPSHOT_REF, work.snapshot]);
    try {
      const fetched = await runGit(this.source, store, [
        "-c",
        "gc.auto=0",
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        ...(work.shallow ? ["--update-shallow"] : []),
        ws,
        `+refs/*:${prefix}/refs/*`,
        `+HEAD:${prefix}/HEAD`,
      ]);
      if (fetched.code !== 0) {
        throw new WorkspaceError(
          "provider-failed",
          `workspace ${ws} could not be ${what} in ${store}: ${oneLine(fetched.stderr.trim() || fetched.stdout.trim() || `git fetch exited ${fetched.code}`)}`,
          ws,
        );
      }
      // The snapshot came in with the clone's refs, under its temporary name: give it its own.
      if (work.snapshot !== null) {
        const carried = `${prefix}/${SHELF_SNAPSHOT_REF}`;
        await gitOk(this.source, store, ["update-ref", "--no-deref", `${prefix}/snapshot`, work.snapshot]);
        await gitOk(this.source, store, ["update-ref", "--no-deref", "-d", carried]);
      }
      const expected = savedRefs(prefix, work);
      const problem = await refsProblem(this.source, store, prefix, expected, false);
      if (problem !== null) throw new WorkspaceError("provider-failed", `workspace ${ws} could not be ${what}: ${problem}`, ws);
      return expected.length;
    } finally {
      if (work.snapshot !== null) await runGit(this.clone, ws, ["update-ref", "--no-deref", "-d", SHELF_SNAPSHOT_REF]).catch(() => undefined);
    }
  }

  /** `shelve`'s work on a present clone that passed its checks. */
  private async shelveInto(handle: WorkspaceHandle, record: WorkspaceRecord): Promise<ShelveResult> {
    const ws = handle.path;
    const { cardId } = handle;
    const work = await this.workState(ws, cardId, record);
    const store = this.shelfStore();
    const prefix = `${SHELF_REF_PREFIX}${cardId}`;
    const shelvedAt = this.clock();
    let saved = 0;
    await withWorkspaceLock(store, async () => {
      await this.ensureShelf(store);
      // Whatever an earlier shelve of this card left behind goes first, so the shelf holds only this one.
      await this.dropShelfRefs(store, prefix);
      try {
        saved = await this.fetchWorkInto(store, ws, prefix, work, "shelved");
        this.writeShelfRecord({
          version: 1,
          cardId,
          record,
          head: work.head,
          headRef: work.headRef,
          onCardBranch: work.headRef === `refs/heads/${work.branch}`,
          snapshot: work.snapshot,
          refs: work.refs,
          symrefs: work.symrefs,
          shallow: work.shallow,
          shelvedAt,
        });
      } catch (err) {
        await this.dropShelfRefs(store, prefix).catch(() => undefined);
        fs.rmSync(this.shelfRecordPath(cardId), { force: true });
        throw err;
      }
    });
    fs.rmSync(ws, { recursive: true, force: true });
    deleteRecord(this.base, cardId);
    return {
      outcome: "shelved",
      path: ws,
      shelf: { store, name: `${prefix}/`, head: work.head, shelvedAt },
      tip: work.tip,
      saved,
      changed: work.changed,
      detail: record.detail,
    };
  }

  // ── Backup: packing a card's work and receiving it on another host ─────

  /**
   * Whether the card's work could be packed now, as `packWork` would check it:
   * null for a `shelved`, `absent` or `missing` clone and for a present one
   * `shelve` would take, else `shelve`'s refusal (`foreign`, `untrusted`,
   * `conflicted`, `stash`). Changes nothing.
   */
  async workCheck(handle: WorkspaceHandle): Promise<WorkRefusal | null> {
    checkHandle(this, handle);
    return withWorkspaceLock(handle.path, async () => {
      const seen = await this.inspect(handle);
      if (seen.state === "foreign") return { reason: "foreign", message: seen.mismatch ?? foreignMessage(handle.path), paths: [] };
      if (seen.state !== "present") return null;
      return this.workRefusal(handle.path);
    });
  }

  /**
   * Packs the card's clone into a new bare repository `<workDir>/<cardId>.git`
   * (no templates, the checkout's object format) and writes its pack record
   * `<workDir>/<cardId>.json`, laid out as the shelf keeps it. A `present`
   * clone is checked as `shelve` checks it, then its refs, HEAD and
   * uncommitted work are fetched from it, as `shelve` fetches them; the clone
   * and its record stay, and the snapshot's temporary ref is always deleted
   * again. A `shelved` one is fetched from the shelf under the shelf's lock and
   * checked against the shelf record. Every saved id is checked. Nothing is
   * written to the clone's refs, its record, the shelf or origin. Any other
   * state, `every_run`, or a repository already there throws; a failure removes
   * what this call wrote under `workDir` and throws.
   */
  async packWork(handle: WorkspaceHandle, workDir: string, opts: { address: string }): Promise<PackResult> {
    checkHandle(this, handle);
    const { cardId } = handle;
    const repo = path.join(workDir, `${cardId}.git`);
    const recordFile = path.join(workDir, `${cardId}.json`);
    const prefix = `${SHELF_REF_PREFIX}${cardId}`;
    if (this.everyRun) {
      throw new WorkspaceError("provider-failed", `card ${cardId}'s clone starts over before every run (fetch: every_run); there is no work to pack`, handle.path);
    }
    return withWorkspaceLock(handle.path, async (): Promise<PackResult> => {
      const seen = await this.inspect(handle);
      if (seen.state !== "present" && seen.state !== "shelved") {
        const why = seen.state === "foreign" ? (seen.mismatch ?? foreignMessage(handle.path)) : `it is ${seen.state}`;
        throw new WorkspaceError("provider-failed", `card ${cardId}'s workspace ${handle.path} cannot be packed: ${why}`, handle.path);
      }
      if (lstatOrNull(repo) !== null || lstatOrNull(recordFile) !== null) {
        throw new WorkspaceError("provider-failed", `${repo} or ${recordFile} is there already`, repo);
      }
      try {
        await this.initBare(repo);
        let packed: Omit<PackRecord, "version" | "cardId" | "address" | "savedAt" | "from">;
        let saved: number;
        if (seen.state === "present") {
          const refused = await this.workRefusal(handle.path);
          if (refused !== null) throw new WorkspaceError(refused.reason === "untrusted" ? "untrusted" : "provider-failed", refused.message, handle.path);
          const work = await this.workState(handle.path, cardId, seen.record);
          saved = await this.fetchWorkInto(repo, handle.path, prefix, work, "packed");
          packed = {
            ...packedOrigin(seen.record, work.branch),
            head: work.head,
            headRef: work.headRef,
            onCardBranch: work.headRef === `refs/heads/${work.branch}`,
            snapshot: work.snapshot,
            refs: work.refs,
            symrefs: work.symrefs,
            shallow: work.shallow,
          };
        } else {
          const { shelf } = seen as Extract<Inspection, { state: "shelved" }>;
          const store = this.shelfStore();
          await withWorkspaceLock(store, async () => {
            const fetched = await runGit(this.source, repo, [
              "-c",
              "gc.auto=0",
              "fetch",
              "--quiet",
              "--no-tags",
              "--no-recurse-submodules",
              "--no-write-fetch-head",
              ...(shelf.shallow ? ["--update-shallow"] : []),
              store,
              `+${prefix}/*:${prefix}/*`,
            ]);
            if (fetched.code !== 0) {
              throw new WorkspaceError(
                "provider-failed",
                `card ${cardId}'s shelf in ${store} could not be packed: ${oneLine(fetched.stderr.trim() || fetched.stdout.trim() || `git fetch exited ${fetched.code}`)}`,
                store,
              );
            }
          });
          const expected = savedRefs(prefix, shelf);
          const problem = await refsProblem(this.source, repo, prefix, expected, true);
          if (problem !== null) throw new WorkspaceError("provider-failed", `card ${cardId}'s shelf in ${store} could not be packed: ${problem}`, store);
          saved = expected.length;
          packed = {
            ...packedOrigin(shelf.record, shelf.record.detail.branch ?? this.branchFor(cardId)),
            head: shelf.head,
            headRef: shelf.headRef,
            onCardBranch: shelf.onCardBranch,
            snapshot: shelf.snapshot,
            refs: shelf.refs,
            symrefs: shelf.symrefs,
            shallow: shelf.shallow,
          };
        }
        const record: PackRecord = { version: 1, cardId, address: opts.address, ...packed, savedAt: this.clock(), from: seen.state };
        writeJsonFile(recordFile, record);
        return { cardId, repo, recordFile, record, saved };
      } catch (err) {
        fs.rmSync(repo, { recursive: true, force: true });
        fs.rmSync(recordFile, { force: true });
        throw err;
      }
    });
  }

  /**
   * Takes the card's work from `<workDir>/<cardId>.git` and its pack record
   * into this host's shelf, so the card's next run builds its clone at
   * `handle.path` from it (`describe` says `shelved`). Under the workspace
   * lock the card's workspace must be `absent`. Under the shelf's lock the
   * pack's `refs/nexus-transit/shelf/<cardId>/*` are fetched into the shelf
   * (`ensureShelf`) and every id is checked against the pack record, which
   * must list exactly the refs the pack holds. The shelf record's `record` is
   * what `create` would write here: this provider's path, checkout and origin,
   * with the pack's branch, base commit, start point and depth. A failure
   * removes what this call added to the shelf and throws.
   */
  async receiveWork(handle: WorkspaceHandle, workDir: string): Promise<ReceiveResult> {
    checkHandle(this, handle);
    const { cardId } = handle;
    const repo = path.join(workDir, `${cardId}.git`);
    const pack = readPackRecord(path.join(workDir, `${cardId}.json`), cardId);
    if (pack.branch !== this.branchFor(cardId)) {
      throw new WorkspaceError(
        "config-mismatch",
        `card ${cardId}'s packed clone is on branch ${pack.branch}, and this board's git-clone provider names it ${this.branchFor(cardId)}`,
        handle.path,
      );
    }
    if (lstatOrNull(path.join(repo, "HEAD")) === null) throw new WorkspaceError("provider-failed", `${repo} is not a bare repository`, repo);
    return withWorkspaceLock(handle.path, async (): Promise<ReceiveResult> => {
      const seen = await this.inspect(handle);
      if (seen.state !== "absent") {
        throw new WorkspaceError("foreign", `card ${cardId}'s workspace ${handle.path} is not empty here (${seen.state})`, handle.path);
      }
      const store = this.shelfStore();
      const prefix = `${SHELF_REF_PREFIX}${cardId}`;
      const expected = savedRefs(prefix, pack);
      const packed = await refsProblem(this.source, repo, prefix, expected, true);
      if (packed !== null) throw new WorkspaceError("provider-failed", `the pack ${repo} does not match its record: ${packed}`, repo);
      const origin = await this.originForNewClone();
      const shelvedAt = this.clock();
      await withWorkspaceLock(store, async () => {
        await this.ensureShelf(store);
        await this.dropShelfRefs(store, prefix);
        try {
          const fetched = await runGit(this.source, store, [
            "-c",
            "gc.auto=0",
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            ...(pack.shallow ? ["--update-shallow"] : []),
            repo,
            `+${prefix}/*:${prefix}/*`,
          ]);
          if (fetched.code !== 0) throw new Error(fetched.stderr.trim() || fetched.stdout.trim() || `git fetch exited ${fetched.code}`);
          const problem = await refsProblem(this.source, store, prefix, expected, true);
          if (problem !== null) throw new Error(problem);
          this.writeShelfRecord({
            version: 1,
            cardId,
            record: {
              version: 1,
              kind: this.kind,
              cardId,
              path: handle.path,
              provisionedBy: pack.provisionedBy,
              provisionedAt: pack.provisionedAt,
              detail: {
                repo: this.checkout,
                branch: pack.branch,
                baseCommit: pack.baseCommit,
                startPoint: pack.startPoint,
                origin,
                ...(pack.depth === null ? {} : { depth: String(pack.depth) }),
              },
            },
            head: pack.head,
            headRef: pack.headRef,
            onCardBranch: pack.onCardBranch,
            snapshot: pack.snapshot,
            refs: pack.refs,
            symrefs: pack.symrefs,
            shallow: pack.shallow,
            shelvedAt,
          });
        } catch (err) {
          await this.dropShelfRefs(store, prefix).catch(() => undefined);
          fs.rmSync(this.shelfRecordPath(cardId), { force: true });
          throw new WorkspaceError("provider-failed", `card ${cardId}'s work could not be taken into the shelf ${store}: ${oneLine(errorMessage(err))}`, store, { cause: err });
        }
      });
      return { cardId, path: handle.path, shelf: { store, name: `${prefix}/`, head: pack.head, shelvedAt }, saved: expected.length };
    });
  }

  /** Forgets a `shelved` card's shelf entry (refs and record), as `receiveWork` made it; nothing for any other state. */
  async forgetShelved(handle: WorkspaceHandle): Promise<void> {
    checkHandle(this, handle);
    await withWorkspaceLock(handle.path, async () => {
      if ((await this.inspect(handle)).state === "shelved") await this.dropShelfEntry(handle.cardId);
    });
  }

  /**
   * The `origin` a clone made here now gets, as `cloneInto` sets it: the
   * configured `origin`, else the checkout's own `origin` URL, else what
   * `git clone` names (a file URL for a shallow clone or a checkout that
   * borrows objects, else the checkout's path).
   */
  private async originForNewClone(): Promise<string> {
    if (this.origin !== null) return this.origin;
    const sourceOrigin = await runGit(this.source, this.checkout, ["remote", "get-url", "origin"]);
    if (sourceOrigin.code === 0 && sourceOrigin.stdout.trim() !== "") return sourceOrigin.stdout.trim();
    return this.depth !== null || borrowsObjects(this.commonDir) ? pathToFileURL(this.checkout).href : this.checkout;
  }

  /**
   * Makes a `shelved` clone again from the shelf (`rebuildFromShelf`), outside
   * provisioning; null when the card's clone is not shelved.
   */
  async unshelve(handle: WorkspaceHandle): Promise<WorkspaceShelf | null> {
    checkHandle(this, handle);
    return withWorkspaceLock(handle.path, async () => {
      const seen = await this.inspect(handle);
      if (seen.state !== "shelved") return null;
      return this.rebuildFromShelf(handle, seen.shelf);
    });
  }

  /**
   * Builds the shelved clone again at its path, in
   * `<base>/.nexus-transit/<cardId>.staging` and renamed into place last, as
   * `cloneInto` does: a new repository (no templates, so no hooks) holding
   * only objects fetched from the shelf, every saved ref at its saved id
   * (entry snapshots with a reflog), the symbolic refs, HEAD on the ref it
   * named or detached at its id, the working tree and index as saved, the
   * `origin` remote the record names, the checkout's identity, and the record
   * written verbatim. Neither origin nor the checkout is read for objects.
   * Then the card's shelf entry is deleted. A failure throws `provider-failed`,
   * leaves nothing at the clone path and keeps the shelf. Called under the
   * workspace lock; plain git, as the staging directory is new.
   */
  private async rebuildFromShelf(handle: WorkspaceHandle, shelf: ShelfRecord): Promise<WorkspaceShelf> {
    const { cardId } = handle;
    const ws = handle.path;
    const store = this.shelfStore();
    const prefix = `${SHELF_REF_PREFIX}${cardId}`;
    const records = recordDir(this.base);
    const staging = path.join(records, `${cardId}.staging`);
    fs.mkdirSync(records, { recursive: true });
    fs.rmSync(staging, { recursive: true, force: true });
    let wroteRecord = false;
    try {
      if (lstatOrNull(path.join(store, "HEAD")) === null) throw new Error(`the shelf ${store} is gone`);
      const format = await runGit(this.source, store, ["rev-parse", "--show-object-format"]);
      const formatArgs = format.code === 0 && format.stdout.trim() !== "" ? [`--object-format=${format.stdout.trim()}`] : [];
      await gitOk(this.source, records, ["init", "--quiet", "--template=", ...formatArgs, staging]);
      const fetched = await withWorkspaceLock(store, () =>
        runGit(this.source, staging, [
          "-c",
          "gc.auto=0",
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-recurse-submodules",
          "--no-write-fetch-head",
          "--update-head-ok",
          ...(shelf.shallow ? ["--update-shallow"] : []),
          store,
          `+${prefix}/refs/*:refs/*`,
          `+${prefix}/HEAD:${SHELF_HEAD_REF}`,
          ...(shelf.snapshot === null ? [] : [`+${prefix}/snapshot:${SHELF_SNAPSHOT_REF}`]),
        ]),
      );
      if (fetched.code !== 0) throw new Error(fetched.stderr.trim() || fetched.stdout.trim() || `git fetch exited ${fetched.code}`);
      const signed: GitCtx = { ...this.source, env: { ...(this.source.env ?? process.env), ...SNAPSHOT_IDENTITY } };
      for (const [ref, id] of Object.entries(shelf.refs)) {
        if (!ref.startsWith(SNAPSHOT_REF_PREFIX)) continue;
        await gitOk(signed, staging, ["update-ref", "--no-deref", "-d", ref]);
        await gitOk(signed, staging, ["update-ref", "--create-reflog", "-m", "nexus transit: entry snapshot", ref, id, ""]);
      }
      for (const [ref, target] of Object.entries(shelf.symrefs)) await gitOk(this.source, staging, ["symbolic-ref", ref, target]);
      if (shelf.headRef !== null) await gitOk(this.source, staging, ["symbolic-ref", "HEAD", shelf.headRef]);
      else await gitOk(this.source, staging, ["update-ref", "--no-deref", "HEAD", shelf.head]);
      await gitOk(this.source, staging, ["update-ref", "--no-deref", "-d", SHELF_HEAD_REF]);

      const held = new Map<string, string>();
      for (const line of (await gitOk(this.source, staging, ["for-each-ref", "--format=%(refname)%00%(objectname)"])).split("\n")) {
        const [ref, id] = line.split("\0");
        if (ref !== undefined && ref !== "" && id !== undefined) held.set(ref, id);
      }
      for (const [ref, id] of Object.entries(shelf.refs)) {
        if (held.get(ref) !== id) throw new Error(`${ref} is at ${held.get(ref) ?? "nothing"} after the fetch, not ${id}`);
      }
      const headNow = await resolveCommit(this.source, staging, "HEAD");
      if (headNow !== shelf.head) throw new Error(`HEAD is at ${headNow ?? "nothing"} after the fetch, not ${shelf.head}`);

      await gitOk(this.source, staging, ["read-tree", "--reset", "-u", "HEAD"]);
      if (shelf.snapshot !== null) {
        await restoreSnapshot(this.source, staging, { id: shelf.snapshot, ref: `${prefix}/snapshot in ${store}` }, shelf.head);
        await gitOk(this.source, staging, ["update-ref", "--no-deref", "-d", SHELF_SNAPSHOT_REF]);
      }
      const origin = shelf.record.detail.origin;
      if (origin !== undefined && origin !== "") await gitOk(this.source, staging, ["remote", "add", "origin", origin]);
      await this.writeIdentity(staging);
      const alternates = path.join(staging, ".git", "objects", "info", "alternates");
      if (lstatOrNull(alternates) !== null) throw new Error(`${alternates} exists after fetching from the shelf`);
      if (lstatOrNull(ws) !== null) throw new Error(`something is at ${ws} already`);
      writeRecord(this.base, shelf.record);
      wroteRecord = true;
      fs.renameSync(staging, ws);
    } catch (err) {
      fs.rmSync(staging, { recursive: true, force: true });
      if (wroteRecord) deleteRecord(this.base, cardId);
      throw new WorkspaceError(
        "provider-failed",
        `workspace ${ws} could not be made again from its shelf in ${store}: ${oneLine(errorMessage(err))}; the shelf still holds its work`,
        ws,
        { cause: err },
      );
    }
    // The clone is whole: the shelf entry has done its work. A failure to forget it is left for the next provision of the present clone.
    await this.dropShelfEntry(cardId).catch(() => undefined);
    return { store, name: `${prefix}/`, head: shelf.head, shelvedAt: shelf.shelvedAt };
  }

  /** Why an operation that needs a present clone cannot run: not provisioned, missing, or shelved. */
  private notPresent(handle: WorkspaceHandle, state: Exclude<Inspection["state"], "present" | "foreign">): WorkspaceError {
    if (state === "shelved") {
      return new WorkspaceError(
        "not-provisioned",
        `workspace ${handle.path} for card ${handle.cardId} is shelved in ${this.shelfStore()}; it is made again from there when the card next runs`,
        handle.path,
      );
    }
    return notProvisioned(handle.path, handle.cardId, state === "missing");
  }

  private async inspect(handle: WorkspaceHandle): Promise<Inspection> {
    const record = readRecord(this.base, handle.cardId);
    const st = lstatOrNull(handle.path);
    if (record === null && st === null) {
      const shelf = this.readShelfRecord(handle.cardId);
      if (shelf === null) return { state: "absent", record: null };
      const mismatch = recordMismatch(shelf.record, [
        ["kind", this.kind],
        ["path", handle.path],
        ["repo", this.checkout],
        ["branch", this.branchFor(handle.cardId)],
      ]);
      if (mismatch !== null) return { state: "foreign", record: null, mismatch };
      return { state: "shelved", record: null, shelf };
    }
    if (record === null) return { state: "foreign", record: null, mismatch: null };
    const mismatch = recordMismatch(record, [
      ["kind", this.kind],
      ["path", handle.path],
      ["repo", this.checkout],
      ["branch", this.branchFor(handle.cardId)],
    ]);
    if (mismatch !== null) return { state: "foreign", record, mismatch };
    const startsOver = record.detail.everyRun === "true";
    if (!this.everyRun && startsOver) {
      return {
        state: "foreign",
        record,
        mismatch:
          `workspace ${handle.path} was made by stage "${record.provisionedBy}" with fetch: every_run, which replaces it before every run; ` +
          `this stage's provider does not, and a stage that builds on the card's work cannot share a clone with one that starts over: give one of them a base of its own`,
      };
    }
    // An every-run provider adopts an unmarked record its own stage made (a clone from before `every_run`).
    if (this.everyRun && !startsOver && record.provisionedBy !== handle.stage) {
      return {
        state: "foreign",
        record,
        mismatch:
          `workspace ${handle.path} was made by stage "${record.provisionedBy}", whose provider keeps its clone between runs; ` +
          `this stage's provider has fetch: every_run and would replace it before every run: give this stage's workspace_provider a base of its own`,
      };
    }
    if (st === null) return { state: "missing", record };
    // Only a directory whose own `.git` directory, borrowing no other repository's
    // through `commondir`, makes it its own top level is a clone this provider can vouch for.
    if (
      !st.isDirectory() ||
      !lstatOrNull(path.join(handle.path, ".git"))?.isDirectory() ||
      lstatOrNull(path.join(handle.path, ".git", "commondir")) !== null
    ) {
      return { state: "foreign", record, mismatch: null };
    }
    const top = await runGit(this.clone, handle.path, ["rev-parse", "--show-toplevel"]);
    if (top.code !== 0 || realPathOf(top.stdout.trim()) !== handle.path) return { state: "foreign", record, mismatch: null };
    return { state: "present", record };
  }

  private foreignError(handle: WorkspaceHandle, mismatch: string | null): WorkspaceError {
    if (mismatch !== null) return new WorkspaceError("config-mismatch", mismatch, handle.path);
    return new WorkspaceError("foreign", foreignMessage(handle.path), handle.path);
  }
}

/** The paths git names under "would be overwritten by checkout:" (or "… by merge:"), each on its own tab-indented line. */
function overwrittenPaths(said: string): string[] {
  const paths: string[] = [];
  let listing = false;
  for (const line of said.split("\n")) {
    if (/would be (overwritten|removed) by /.test(line)) {
      listing = true;
      continue;
    }
    if (listing && line.startsWith("\t")) paths.push(line.trim());
    else listing = false;
  }
  return paths;
}

/** Git's one-line summary of a replay that stopped: its first CONFLICT or error line, else its first line that is not a hint. */
function rebaseSummary(said: string, code: number): string {
  const lines = said
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("hint:"));
  const line = lines.find((l) => l.startsWith("CONFLICT")) ?? lines.find((l) => /^(error|fatal):/.test(l)) ?? lines[0];
  return oneLine(line ?? `git rebase exited ${code} and said nothing`);
}

/** A commit as `git cat-file commit` gives it: what `applyCommitIdentity` keeps or replaces. */
interface ParsedCommit {
  id: string;
  tree: string;
  parents: string[];
  /** `date` is the raw `<epoch> <zone>`. */
  author: GitPerson & { date: string };
  committer: GitPerson & { date: string };
  message: string;
}

const PERSON_HEADER = /^(.*?) ?<([^>]*)> (-?\d+) ([+-]\d{4})$/;

function parsePersonHeader(id: string, key: string, value: string | undefined): GitPerson & { date: string } {
  const m = value === undefined ? null : PERSON_HEADER.exec(value);
  if (m === null) throw new Error(`commit ${id} has no readable ${key} line`);
  return { name: m[1], email: m[2], date: `${m[3]} ${m[4]}` };
}

/** `git cat-file commit <id>` read: its tree, parents, author, committer and message; other headers are ignored. */
function parseCommitObject(id: string, text: string): ParsedCommit {
  const end = text.indexOf("\n\n");
  const header = end === -1 ? text : text.slice(0, end);
  const message = end === -1 ? "" : text.slice(end + 2);
  let tree: string | null = null;
  const parents: string[] = [];
  let author: string | undefined;
  let committer: string | undefined;
  for (const line of header.split("\n")) {
    if (line.startsWith(" ")) continue;
    const space = line.indexOf(" ");
    const key = space === -1 ? line : line.slice(0, space);
    const value = space === -1 ? "" : line.slice(space + 1);
    if (key === "tree") tree = value;
    else if (key === "parent") parents.push(value);
    else if (key === "author" && author === undefined) author = value;
    else if (key === "committer" && committer === undefined) committer = value;
  }
  if (tree === null || !FULL_OBJECT.test(tree)) throw new Error(`commit ${id} has no readable tree line`);
  return { id, tree, parents, author: parsePersonHeader(id, "author", author), committer: parsePersonHeader(id, "committer", committer), message };
}

/** `GIT_AUTHOR_*` and `GIT_COMMITTER_*` naming `p`. */
function personEnv(p: GitPerson): Record<string, string> {
  return { GIT_AUTHOR_NAME: p.name, GIT_AUTHOR_EMAIL: p.email, GIT_COMMITTER_NAME: p.name, GIT_COMMITTER_EMAIL: p.email };
}

/** The flag `git push --porcelain` printed for `refs/heads/<branch>` (` `, `+`, `-`, `*`, `!`, `=`), or null when it printed none. */
function porcelainFlag(stdout: string, branch: string): string | null {
  for (const line of stdout.split("\n")) {
    const fields = line.split("\t");
    if (fields.length >= 3 && fields[1].endsWith(`:refs/heads/${branch}`)) return fields[0].slice(0, 1);
  }
  return null;
}

/** Whether `git push --porcelain` rejected `refs/heads/<branch>` as a non-fast-forward (`non-fast-forward` or `fetch first`). */
function rejectedNonFastForward(stdout: string, branch: string): boolean {
  for (const line of stdout.split("\n")) {
    const fields = line.split("\t");
    if (fields.length >= 3 && fields[0] === "!" && fields[1].endsWith(`:refs/heads/${branch}`)) {
      return /non-fast-forward|fetch first/.test(fields.slice(2).join("\t"));
    }
  }
  return false;
}

/**
 * Whether `rel` may be committed from the clone at `ws`: relative,
 * `/`-separated, no empty, `.` or `..` segment, not in `.git`, and a regular
 * file there now (not a symlink).
 */
function committablePath(ws: string, rel: string): boolean {
  if (rel === "" || rel.startsWith("/") || rel.includes("\0")) return false;
  const segments = rel.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  if (segments[0] === ".git") return false;
  return lstatOrNull(path.join(ws, ...segments))?.isFile() ?? false;
}

/**
 * The URL a `fetch: true` clone fetches from, the one its `origin` is set to:
 * the `origin` config key when set, else the checkout's `origin` remote URL.
 * Refuses `invalid-config` when there is neither. Reads config only.
 */
async function fetchUrlOf(git: GitCtx, checkout: string, origin: string | null, use: "fetch" | "push" = "fetch"): Promise<string> {
  if (origin !== null) return origin;
  const got = await runGit(git, checkout, ["remote", "get-url", "origin"]);
  const url = got.code === 0 ? got.stdout.trim() : "";
  if (url === "") {
    const needs =
      use === "push"
        ? `git-clone config key "push": stage needs an origin to push to`
        : `git-clone config key "fetch": true needs an origin to fetch from`;
    throw new WorkspaceError("invalid-config", `${needs}: set the "origin" config key, or give ${checkout} an origin remote`);
  }
  return url;
}

/**
 * `fetch-failed`: `fetch.failure` (default `start point "<start_point>" could
 * not be fetched from <url>`), then `: <said>`, the URL's credentials redacted.
 */
function fetchFailed(fetch: FetchSpec, said: string, cause?: unknown): WorkspaceError {
  const head = fetch.failure ?? `start point ${JSON.stringify(fetch.startPoint)} could not be fetched from ${redactUrl(fetch.url)}`;
  return new WorkspaceError("fetch-failed", `${head}: ${describeFetchFailure(said)}`, null, cause === undefined ? undefined : { cause });
}

/**
 * A failed step of a start-point fetch: `origin` (the fetch from origin, or
 * from the checkout without `fetch`) or `copy` (relay to clone), git's words,
 * and whether git itself refused (`refused`: its words may name a cause) or
 * did not finish or could not run. Null when the step worked.
 */
type FetchStep = { at: "origin" | "copy"; said: string; refused: boolean; cause?: unknown } | null;

/** Runs one fetch and reports it as a `FetchStep` step `at`: never throws. */
async function fetchStep(at: "origin" | "copy", run: () => Promise<GitResult>): Promise<FetchStep> {
  let result: GitResult;
  try {
    result = await run();
  } catch (err) {
    if (err instanceof GitTimeoutError) return { at, said: `git did not finish in ${err.timeoutMs / 1000} s`, refused: false, cause: err };
    return { at, said: errorMessage(err), refused: false, cause: err };
  }
  if (result.code === 0) return null;
  return { at, said: result.stderr.trim() || result.stdout.trim() || `git exited ${result.code} and said nothing`, refused: true };
}
