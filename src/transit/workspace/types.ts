import type { ResolvedCommitIdentity } from "../commitIdentity.js";

// The workspace provider interface: a card gets an isolated place to
// work, addressed deterministically, and released afterwards. Nothing here knows
// how a provider makes that place; only the providers do.

export type WorkspaceKind = "git-worktree" | "git-clone" | "tmpdir";

/** One safe path segment: a card id names a directory under the provider's root. */
export const WORKSPACE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface WorkspaceRequest {
  cardId: string;
  stage: string;
}

/** Plain JSON. `path` is absolute and is the `--workdir` of a single-capsule stage. */
export interface WorkspaceHandle {
  kind: WorkspaceKind;
  cardId: string;
  stage: string;
  path: string;
}

export interface ProvisionResult {
  handle: WorkspaceHandle;
  /** True when this call made the workspace's directory, including making it again for a `missing` one. */
  created: boolean;
  /**
   * Set when a `git-clone` with `push: stage` made the workspace from the
   * card's line of work as its remote holds it: the URL (credentials
   * redacted), the remote's ref and the revision the workspace starts at.
   */
  restored?: { url: string; ref: string; commit: string };
  /**
   * Set when a `git-clone` with `fetch: every_run` made a new workspace from
   * `start_point` as its remote holds it now, replacing any earlier one: the
   * configured `startPoint`, the remote's ref it was taken from, the URL
   * (credentials redacted), the revision the new workspace starts at, and the
   * revision the replaced one had started at (null when there was none).
   */
  startedOver?: { startPoint: string; ref: string; url: string; commit: string; replaced: string | null };
  /**
   * Set when the workspace was `shelved` and this call made it again from its
   * shelf, at the same path, with the same record and the same work.
   */
  unshelved?: WorkspaceShelf;
}

/**
 * - `present`: a record and its directory both exist.
 * - `missing`: a record exists and its directory does not.
 * - `absent`: no record and nothing at the path.
 * - `foreign`: something at the path this provider did not make, or a record that disagrees with it.
 * - `shelved`: no record and nothing at the path, and the provider keeps the
 *   workspace's work in its shelf (`shelve`); the next `provision` or
 *   `unshelve` makes it again. A shelved workspace holds no budget place.
 */
export type WorkspaceState = "present" | "missing" | "absent" | "foreign" | "shelved";

export interface WorkspaceDescription {
  kind: WorkspaceKind;
  cardId: string;
  path: string;
  state: WorkspaceState;
  /** Stage name from the record. */
  provisionedBy: string | null;
  /** Epoch ms from the record. */
  provisionedAt: number | null;
  detail: Readonly<Record<string, string>>;
}

/**
 * The changed and untracked paths a workspace held when a card entered a
 * stage, saved inside the workspace's own store so a reset to that entry point
 * can put them back: `id` names the saved state, `ref` is the name that keeps it.
 */
export interface WorkspaceSnapshot {
  id: string;
  ref: string;
}

export interface EntryPointOptions {
  /**
   * Save the changed and untracked paths when there are any and the trust
   * check passes, keyed by the run's address (`Stage` or `Stage.track`) and
   * the visit.
   */
  keep?: { address: string; visit: number };
}

/** Where a workspace stands when a card enters a stage: what a rerun of that stage resets to. */
export interface WorkspaceEntryPoint {
  /** Full object name of the revision the workspace is at (HEAD). */
  commit: string;
  /** Changed and untracked paths (`git status`, ignored files left out), relative, `/`-separated, sorted; null when the trust check refused and status was not run. */
  dirty: string[] | null;
  /** The trust check's refusal, when it refused; else null. */
  untrusted: string | null;
  /** The saved changed and untracked paths, when `keep` asked for them and there were any; else null. */
  snapshot: WorkspaceSnapshot | null;
  /** Why `keep` was asked and there were changed paths, but they could not be saved; else null. */
  snapshotError: string | null;
}

/**
 * Which revision holds a file's bytes now: the object id of those bytes,
 * computed without storing it, and the workspace's current revision when that
 * revision holds exactly those bytes at that path. `note` says why `blob` or
 * the revision is null.
 */
export interface WorkspaceFileCommit {
  blob: string | null;
  commit: string | null;
  note: string | null;
}

/**
 * A stored object's bytes and the place they were read from (a real path),
 * or, for each place looked in, `<place> <path>: <why it did not hold them>`.
 */
export type WorkspaceBlobRead = { bytes: Buffer; from: string } | { missing: string[] };

export interface ResetOptions {
  /** Full object name of the revision to reset to; absent resets to the base. */
  to?: string;
  /**
   * With `to` only: after resetting to `to`, put back the changed and
   * untracked paths `entryPoint` saved when the card entered at `to`. Checked
   * before anything changes: a name outside the saved-state namespace is
   * `invalid-request`; one the workspace no longer holds, or that was not
   * saved at `to`, is `snapshot-gone`.
   */
  restore?: WorkspaceSnapshot;
  /**
   * With `to` only: after the reset, `to` becomes the workspace's base (its
   * record's `baseCommit`), so a later reset to the base, the teardown's
   * unpushed check and a recreate all start from it; every other recorded
   * field stays. Given without `to`, `invalid-request`. The result's
   * `detail.newBase` names it. A provider without revisions (tmpdir) ignores it.
   */
  asBase?: boolean;
}

/**
 * The current tip of a git workspace's `start_point`, as `startPointTip`
 * read it for a reset that makes it the new base.
 */
export interface StartPointTip {
  /** Full object name of the tip, now held in the workspace (a git-clone keeps it at `START_POINT_REF`). */
  commit: string;
  /** The configured `start_point`. */
  startPoint: string;
  /** `origin`: fetched from origin (git-clone with `fetch: true`); `checkout`: read in the source checkout. */
  source: "origin" | "checkout";
  /** The origin URL with its credentials redacted, or the source checkout's path. */
  from: string;
  /** Origin's ref (`refs/heads/<b>` or `HEAD`), or `start_point` as named in the checkout. */
  ref: string;
  /** The workspace's recorded base before any reset. */
  previousBase: string;
  /** Revisions reachable from `since` but from neither the tip nor `previousBase`, newest first: what a reset to the tip would drop that `start_point` lacks. */
  unmerged: DroppedCommit[];
}

/** A revision a reset drops from the card's line of work, and its one-line subject. */
export interface DroppedCommit {
  commit: string;
  subject: string;
}

export interface ResetResult {
  path: string;
  /**
   * Paths relative to the workspace, `/`-separated, sorted. With `restore`,
   * a path the reset and restore leave exactly as it is now is left out.
   */
  discarded: string[];
  /** Revisions the reset drops, newest first; empty for a provider without revisions (tmpdir). */
  commits: DroppedCommit[];
  /** A git provider's: `baseCommit`, `resetTo`, `droppedCommits`, `restoredFrom` (the saved state's id) with `restore`, and `newBase` with `asBase`. */
  detail: Readonly<Record<string, string>>;
}

/** What `rebase` moves the workspace onto. */
export interface RebaseOptions {
  /** Full object name (40 or 64 hex) of a revision the workspace holds: the start point's tip. */
  onto: string;
}

/** One of the card's own revisions as `rebase` replayed it: its old and new object names and its subject. */
export interface RebasedCommit {
  from: string;
  commit: string;
  subject: string;
}

/**
 * A remote-tracking ref `rebase` moved in the workspace: `ref`, its full
 * name (such as `refs/remotes/origin/main`), and the revision it held before,
 * null when it did not exist.
 */
export interface TrackingRefMove {
  ref: string;
  previous: string | null;
}

/**
 * What `rebase` did. `current`: HEAD already holds `onto` and the base is
 * `onto`; nothing was written. `adopted`: HEAD already holds `onto`; only the
 * recorded base changed. `moved`: the card had no revisions of its own; HEAD
 * moved to `onto`. `rebased`: the card's own revisions were replayed onto
 * `onto`, oldest first; those the tool dropped, as already there or emptied,
 * are in `skipped`. `conflict`: the work does not apply onto `onto`; `at` is
 * the revision being applied (null for the uncommitted changes); the
 * workspace is as it was. `refused`: nothing was tried and nothing changed.
 * `carried` is the uncommitted paths carried across, sorted (ignored files
 * left out).
 */
export type WorkspaceRebaseResult =
  | { outcome: "current"; base: string; head: string }
  | {
      outcome: "adopted";
      previousBase: string;
      base: string;
      head: string;
      /** The workspace's remote-tracking ref for the line `start_point` names on origin, now at `base`; null when it names none. */
      tracking: TrackingRefMove | null;
    }
  | {
      outcome: "moved";
      previousBase: string;
      base: string;
      previousHead: string;
      head: string;
      carried: string[];
      /** The workspace's remote-tracking ref for the line `start_point` names on origin, now at `base`; null when it names none. */
      tracking: TrackingRefMove | null;
    }
  | {
      outcome: "rebased";
      previousBase: string;
      base: string;
      previousHead: string;
      head: string;
      commits: RebasedCommit[];
      skipped: DroppedCommit[];
      carried: string[];
      /** The workspace's remote-tracking ref for the line `start_point` names on origin, now at `base`; null when it names none. */
      tracking: TrackingRefMove | null;
    }
  | { outcome: "conflict"; previousBase: string; tip: string; at: DroppedCommit | null; paths: string[]; message: string }
  | { outcome: "refused"; reason: "untrusted" | "not-on-branch" | "in-progress" | "rewritten"; message: string };

/** Where a card's work was kept in the source checkout: the full ref name, the full object name of its tip, and the checkout's real path. */
export interface KeptBranch {
  ref: string;
  commit: string;
  repo: string;
}

export interface TeardownOptions {
  /** `source`: a git-clone workspace keeps the card's work in the source checkout before it is removed (see gitClone.ts). Other providers ignore it. */
  keepBranch?: "source";
}

export interface ProvisionOptions {
  /** For an absent git-clone workspace, when it names this provider's checkout: start from its `ref` instead of `start_point`. Other providers ignore it. */
  startFrom?: KeptBranch;
  /**
   * For a git-clone with `push: stage`: whether an absent or missing workspace
   * is made from the card's line of work on its remote when the remote has
   * it, before `startFrom` and `start_point`. Default true; read only with
   * `push: stage`.
   */
  fromRemote?: boolean;
}

/** What `push` needs from the board: the revision this board last recorded pushing, or null when it never did. */
export interface PushOptions {
  lastPushed: string | null;
}

/**
 * What a push of the card's line of work did, and its name on the
 * remote. `url` is the remote's URL with its credentials redacted. `forced`:
 * the remote refused a fast-forward and the push went through with a lease on
 * `lastPushed`. `unchanged`: the remote already held it. A failure is a
 * result, never a throw.
 */
export type WorkspacePushResult =
  | { outcome: "pushed"; branch: string; url: string; commit: string; forced: boolean; unchanged: boolean }
  | { outcome: "failed"; branch: string; url: string; reason: string };

/** What `commitFiles` did: the new revision and the paths it recorded, nothing new to record, or why it would not. */
export type WorkspaceCommitResult =
  | { outcome: "committed"; commit: string; paths: string[] }
  | { outcome: "unchanged" }
  | { outcome: "refused"; reason: string };

/**
 * What `applyCommitIdentity` did to the card's line of work. `unchanged`:
 * every revision not yet on the remote already carries the identity, or there
 * is nothing to look at. `rewritten`: those that did not were made again with
 * it, `from` the old tip, `to` the new one, `rewritten` how many object names
 * changed. `skipped`: nothing was changed, `pending` how many revisions lack
 * the identity (0 when they were not counted), `reason` why.
 */
export type CommitIdentityResult =
  | { outcome: "unchanged"; branch: string }
  | { outcome: "rewritten"; branch: string; from: string; to: string; rewritten: number }
  | { outcome: "skipped"; branch: string; pending: number; reason: string };

/**
 * A ref whose saved work the trunk (`start_point`'s tip) already holds, so a
 * teardown let it go: `ref` named as an `unpushed` refusal names it; the
 * count of its revisions no remote-tracking ref reached; `target` the
 * trunk tip's full object name; and `source` where that tip was read.
 */
export interface TeardownMerged {
  ref: string;
  commits: number;
  target: string;
  source: "origin" | "checkout";
}

/**
 * Where a provider keeps a workspace's work while it is shelved: `store` is
 * the real path of the store (a git-clone's `<base>/.nexus-transit/shelf.git`),
 * `name` the prefix the card's saved names live under there, `head` the full
 * object name of the revision the workspace was at, `shelvedAt` epoch ms.
 */
export interface WorkspaceShelf {
  store: string;
  name: string;
  head: string;
  shelvedAt: number;
}

/**
 * Why a git-clone's work cannot be shelved or packed as it is: `shelve`'s refusals.
 * `paths` lists the unmerged paths for `conflicted`, else empty.
 */
export interface WorkRefusal {
  reason: "untrusted" | "foreign" | "conflicted" | "stash";
  message: string;
  paths: string[];
}

/**
 * What `shelve` did. `shelved`: the work is in the shelf and the workspace is
 * gone (`tip`: the card's own line of work's last revision, or null when it
 * has none; `saved`: how many names the shelf holds for it; `changed`: the
 * uncommitted paths it kept, sorted; `detail`: the record's). `discarded`: the
 * workspace was given back without shelving, as nothing in it outlives the
 * next run (`every-run`) or its directory was already gone (`missing`).
 * `absent`: nothing to shelve. A refusal leaves the workspace untouched and
 * the shelf as it was.
 */
export type ShelveResult =
  | { outcome: "shelved"; path: string; shelf: WorkspaceShelf; tip: string | null; saved: number; changed: string[]; detail: Readonly<Record<string, string>> }
  | { outcome: "discarded"; path: string; why: "missing" | "every-run" }
  | { outcome: "absent"; path: string }
  | { outcome: "refused"; path: string; reason: "untrusted" | "foreign" | "conflicted" | "stash"; message: string; paths: string[] };

/**
 * A refusal is a result, not an error: the caller reports it. `keptBranch` is
 * set only when `keepBranch` kept the card's work in the source checkout;
 * `keep-branch` is a refusal to keep it there.
 */
export type TeardownResult =
  | {
      outcome: "removed";
      path: string;
      kept: string[];
      keptBranch?: KeptBranch;
      /** Refs whose unreached work the trunk already holds (a git-clone's merge check); absent or empty when none. */
      merged?: TeardownMerged[];
      /** Untracked paths the provider's `ignore_untracked` patterns let go with the workspace, sorted; absent or empty when none. */
      ignored?: string[];
    }
  | { outcome: "absent"; path: string }
  | {
      outcome: "refused";
      path: string;
      reason: "dirty" | "unpushed" | "untrusted" | "foreign" | "locked" | "keep-branch";
      message: string;
      paths: string[];
    };

/**
 * One `board_files` entry as the engine hands it to `refreshBoardFiles`:
 * `source` the board file (absolute), `from` as the preset names it (for
 * messages), `to` the relative `/`-separated destination in the workspace.
 */
export interface BoardFileCopy {
  source: string;
  from: string;
  to: string;
}

/** A board file a refresh created or changed in the workspace. */
export interface RefreshedBoardFile {
  to: string;
  from: string;
  change: "created" | "updated";
}

/**
 * What `refreshBoardFiles` did. `refreshed`: every listed file now holds the
 * board's bytes and mode (`files`: the ones created or changed, in list
 * order; `unchanged`: how many already matched). A refusal is a result and
 * leaves the workspace and everything outside it exactly as they were:
 * `untrusted` (the clone's trust check), `unsafe-path` (a destination or
 * `.git/info/exclude` reached through a symbolic link or a non-folder),
 * `unreadable` (a board file missing or not a regular file), `tracked` (the
 * clone's history or index already holds a destination, so a copy would
 * travel with the card's work).
 */
export type BoardFilesResult =
  | { outcome: "refreshed"; files: RefreshedBoardFile[]; unchanged: number }
  | { outcome: "refused"; reason: "untrusted" | "unsafe-path" | "unreadable" | "tracked"; message: string };

export interface WorkspaceProvider {
  readonly kind: WorkspaceKind;
  /** Pure: touches nothing on disk. The path depends on the provider and the card, never on the stage. */
  locate(req: WorkspaceRequest): WorkspaceHandle;
  provision(req: WorkspaceRequest, opts?: ProvisionOptions): Promise<ProvisionResult>;
  describe(handle: WorkspaceHandle): Promise<WorkspaceDescription>;
  /**
   * Where the workspace stands now, for a stage a card is entering: null for a
   * provider with no revisions to reset to (tmpdir). Throws as `reset` does for a
   * workspace that is not `present`; a trust check refusal is a result
   * (`untrusted`), with `dirty` and `snapshot` null. With `opts.keep`, saves
   * the changed and untracked paths (`snapshot`); a save that fails is a
   * result (`snapshotError`). Never changes the working tree, the index or
   * HEAD: its only writes are stored objects and the one name that keeps them.
   */
  entryPoint(handle: WorkspaceHandle, opts?: EntryPointOptions): Promise<WorkspaceEntryPoint | null>;
  /**
   * Which revision holds the file at `relPath` (relative to the workspace,
   * `/`-separated) with its bytes now; null for a provider that keeps no
   * history (tmpdir). Looks in the workspace only when it is `present`, and
   * only after the trust check; a refusal is the result's `note`. Writes
   * nothing (no object, ref, index or working-tree change) and takes no lock.
   */
  fileCommit(handle: WorkspaceHandle, relPath: string): Promise<WorkspaceFileCommit | null>;
  /**
   * The bytes stored under object id `blob`: from the workspace when it is
   * `present` and its trust check passes, else from the source checkout. Null
   * for a provider that keeps no history (tmpdir). Writes nothing and takes no lock.
   */
  readBlob(handle: WorkspaceHandle, blob: string): Promise<WorkspaceBlobRead | null>;
  /**
   * Discards every change: to the base, or with `opts.to` to that revision,
   * keeping ignored files, then with `opts.restore` puts back the saved
   * changed and untracked paths. A malformed `opts.to` is `invalid-request`;
   * one that names no revision in the workspace is `provider-failed`.
   */
  reset(handle: WorkspaceHandle, opts?: ResetOptions): Promise<ResetResult>;
  /**
   * Exactly what `reset` would discard now, with the same result, changing
   * nothing. Throws as `reset` does.
   */
  previewReset(handle: WorkspaceHandle, opts?: ResetOptions): Promise<ResetResult>;
  /**
   * The current tip of `start_point`, made available in the workspace so a
   * reset can go there and make it the base (`asBase`), and the revisions
   * reachable from `opts.since` (default the card's own line of work) that
   * neither that tip nor the recorded base reaches. Null for a provider with
   * no revisions (tmpdir). A git-clone fetches the tip into the clone under
   * `START_POINT_REF`, under the workspace lock and the hardened context: with
   * `fetch: true` from its fetch relay, which plain host git (the user's own
   * config and credentials) first fills from origin; else from the source
   * checkout. That fetch (and the relay's) is its only write. Throws as `reset` does for a workspace that is `foreign`, not
   * `present` or `untrusted`; `fetch-failed` when origin cannot be fetched;
   * `invalid-config` when `start_point` names nothing in the checkout.
   */
  startPointTip(handle: WorkspaceHandle, opts?: { since?: string }): Promise<StartPointTip | null>;
  /**
   * Moves the card's line of work onto `opts.onto` (the start point's tip
   * `startPointTip` made available) and makes it the recorded base: its own
   * revisions replayed there, its uncommitted changes carried across. Null for
   * a provider that does not rebase (tmpdir, git-worktree). Throws as `reset`
   * does for a workspace that is `foreign` or not `present`; a malformed
   * `onto`, or one naming no revision in the workspace, is `invalid-request`.
   * A refusal or a conflict is a result, and leaves the workspace exactly as
   * it was.
   */
  rebase(handle: WorkspaceHandle, opts: RebaseOptions): Promise<WorkspaceRebaseResult | null>;
  /** The `release` hook. Removes only what the provider made. */
  teardown(handle: WorkspaceHandle, opts?: TeardownOptions): Promise<TeardownResult>;
  /**
   * Sends the card's line of work to the provider's remote: null for a
   * provider that does not push (tmpdir, git-worktree, a git-clone without
   * `push: stage`). Never throws for the workspace's state, a trust refusal,
   * the tool or the network: those are a `failed` result.
   */
  push(handle: WorkspaceHandle, opts: PushOptions): Promise<WorkspacePushResult | null>;
  /**
   * Records the files at `relPaths` (relative to the workspace,
   * `/`-separated) in the card's line of work, and nothing else: null for a
   * provider that keeps no such history of its own (tmpdir, git-worktree). A
   * refusal is a result, never a throw.
   */
  commitFiles(handle: WorkspaceHandle, relPaths: readonly string[], message: string): Promise<WorkspaceCommitResult | null>;
  /**
   * Makes every revision of the card's line of work that the remote does not
   * hold yet carry the context's `commitIdentity` (author, committer and
   * co-author line), keeping each tree and date: null for a provider that
   * writes no such history of its own (tmpdir, git-worktree) and for one made
   * without an identity. Never changes the working tree or the index. A
   * refusal or failure is a `skipped` result, never a throw.
   */
  applyCommitIdentity(handle: WorkspaceHandle): Promise<CommitIdentityResult | null>;
  /**
   * Copies each board file into the workspace at its `to`, writing only the
   * ones that are absent or differ in bytes or mode, and adds `/<to>` to the
   * clone's `.git/info/exclude` so git never picks them up: null for a
   * provider that has no clone of its own (tmpdir, git-worktree). Checks every
   * path, source and tracked state before writing anything; a refusal is a
   * result. Throws `WorkspaceError` for a workspace that is `foreign` or not
   * `present`, and for a write that fails part way.
   */
  refreshBoardFiles(handle: WorkspaceHandle, files: readonly BoardFileCopy[]): Promise<BoardFilesResult | null>;
  /**
   * Puts the workspace's work (every saved name, the current revision, and
   * the uncommitted working tree and index) into the provider's shelf, then
   * removes the workspace, so it holds no budget place: null for a provider
   * without a shelf (tmpdir, git-worktree). A refusal is a result; a failure
   * part way throws, keeping the workspace and leaving the shelf as it was.
   */
  shelve(handle: WorkspaceHandle): Promise<ShelveResult | null>;
  /**
   * Makes a `shelved` workspace again from its shelf, as `provision` does, and
   * returns the shelf it came from; null when nothing is shelved or the
   * provider has no shelf. A failure throws and keeps the shelf.
   */
  unshelve(handle: WorkspaceHandle): Promise<WorkspaceShelf | null>;
  /** For a merge queue; only the `git-clone` provider has these three. */
  queueRemote?(): Promise<{ dir: string; fetchUrl: string; pushUrl: string }>;
  exportBranch?(handle: WorkspaceHandle, repo: string, ref: string): Promise<string>;
  importRef?(handle: WorkspaceHandle, repo: string, from: string, to: string): Promise<void>;
}

/** A preset's `workspace_provider` (`{ type, budget?, config? }`); `budget` is not read here. */
export interface WorkspaceProviderSpec {
  type: string;
  config?: Record<string, unknown> | null;
}

export interface WorkspaceContext {
  projectDir: string;
  /** Defaults to `Date.now`. */
  clock?: () => number;
  /** Defaults to `"git"`. */
  gitBinary?: string;
  /** Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** How long a `git-clone` fetch from origin may take, in milliseconds; defaults to `DEFAULT_FETCH_TIMEOUT_MS`. */
  fetchTimeoutMs?: number;
  /**
   * The board's author and co-author (preset `commit_identity`): a `git-clone`
   * writes its author into each workspace's config and `applyCommitIdentity`
   * enforces it. Undefined or null: no identity, as before.
   */
  commitIdentity?: ResolvedCommitIdentity | null;
}
