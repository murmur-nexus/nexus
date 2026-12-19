// The `git-worktree` provider: a linked worktree per card at `<base>/<cardId>`,
// on a branch of its own, `<branch_prefix><cardId>`. The base is a sibling of
// the checkout by default, `<parent>/<repo-name>-worktrees`, outside its working
// tree. The provider never commits, pushes or stashes, and never changes the
// checkout's HEAD, index or working tree.
//
// A capsule can write the worktree's files and its `.git` file, but not the
// repository's own config, hooks or the worktree's index. So nexus runs plain
// git there, never inside a submodule, and a reset or teardown refuses a
// worktree holding a populated submodule: that nested repository's `.git` is
// the capsule's to write. A worktree whose `.git` file names any gitdir but the
// one git registers for its path is not this provider's (`gitdirIsOurs`).
import fs from "node:fs";
import path from "node:path";

import { foreignMessage, notProvisioned, WorkspaceError } from "./errors.js";
import {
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
  restoreDiscards,
  runGit,
  STATUS_ARGS,
  verifySnapshot,
  type GitCtx,
  readEntryPoint,
  resetWorkTree,
} from "./git.js";
import { checkHandle, checkRequest, lstatOrNull, readConfigStrings, realPathOf, sortedPaths } from "./paths.js";
import { deleteRecord, readRecord, recordDir, recordMismatch, writeRecord, type WorkspaceRecord } from "./records.js";
import { withWorkspaceLock } from "./serialize.js";
import type {
  BoardFileCopy,
  RebaseOptions,
  EntryPointOptions,
  PushOptions,
  ProvisionOptions,
  ProvisionResult,
  ResetOptions,
  ResetResult,
  StartPointTip,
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
  WorkspaceSnapshot,
} from "./types.js";

const CONFIG_KEYS = ["repo", "base", "branch_prefix", "start_point"] as const;
const DEFAULT_BASE = "<parent>/<repo-name>-worktrees";
const DIRTY_LIST_LIMIT = 5;

interface WorktreeEntry {
  path: string;
  /** `refs/heads/<b>`, or null for a detached or bare entry. */
  branch: string | null;
  locked: boolean;
  prunable: boolean;
}

type Inspection =
  | { state: "absent"; record: null; entry: null }
  | { state: "foreign"; record: WorkspaceRecord | null; mismatch: string | null; entry: WorktreeEntry | null }
  | { state: "present" | "missing"; record: WorkspaceRecord; entry: WorktreeEntry | null };

/** `git worktree list --porcelain -z`: NUL-separated attribute lines, an empty field between entries. */
function parseWorktreeList(out: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const field of out.split("\0")) {
    if (field === "") {
      cur = null;
      continue;
    }
    if (field.startsWith("worktree ")) {
      cur = { path: field.slice("worktree ".length), branch: null, locked: false, prunable: false };
      entries.push(cur);
    } else if (cur !== null) {
      if (field.startsWith("branch ")) cur.branch = field.slice("branch ".length);
      else if (field === "locked" || field.startsWith("locked ")) cur.locked = true;
      else if (field === "prunable" || field.startsWith("prunable ")) cur.prunable = true;
    }
  }
  return entries;
}

export class GitWorktreeProvider implements WorkspaceProvider {
  readonly kind = "git-worktree" as const;
  /** Real path of the checkout's top level. */
  readonly checkout: string;
  /** Real path of the git common directory. */
  readonly commonDir: string;
  /** Real path of the directory the worktrees and `.nexus-transit` live in. */
  readonly base: string;
  readonly branchPrefix: string;
  readonly startPoint: string;
  private readonly git: GitCtx;
  /** `git` hardened against the worktree's files, for the read-only commands `fileCommit` and `readBlob` run there. */
  private readonly hardened: GitCtx;
  private readonly clock: () => number;

  private constructor(
    fields: { checkout: string; commonDir: string; base: string; branchPrefix: string; startPoint: string },
    ctx: WorkspaceContext,
  ) {
    this.checkout = fields.checkout;
    this.commonDir = fields.commonDir;
    this.base = fields.base;
    this.branchPrefix = fields.branchPrefix;
    this.startPoint = fields.startPoint;
    this.git = { env: ctx.env, gitBinary: ctx.gitBinary };
    this.hardened = { ...this.git, untrustedRepo: true };
    this.clock = ctx.clock ?? Date.now;
  }

  /**
   * Reads `config` (`repo`, `base`, `branch_prefix`, `start_point`), finds the
   * checkout and refuses a base inside it, inside its git common directory or
   * inside the project directory. Runs git read-only; writes nothing.
   */
  static async create(config: Record<string, unknown>, ctx: WorkspaceContext): Promise<GitWorktreeProvider> {
    const cfg = readConfigStrings("git-worktree", config, CONFIG_KEYS);
    const source = await resolveGitSource("git-worktree", cfg, ctx, { defaultBase: DEFAULT_BASE, noun: "worktrees" });
    return new GitWorktreeProvider(source, ctx);
  }

  /** The card's branch name, `<branch_prefix><cardId>`. */
  branchFor(cardId: string): string {
    return `${this.branchPrefix}${cardId}`;
  }

  locate(req: WorkspaceRequest): WorkspaceHandle {
    checkRequest(req);
    return { kind: this.kind, cardId: req.cardId, stage: req.stage, path: path.join(this.base, req.cardId) };
  }

  /** `opts` is ignored: the card branch already lives in the source repository, so provisioning starts from it and teardown keeps it. */
  async provision(req: WorkspaceRequest, _opts?: ProvisionOptions): Promise<ProvisionResult> {
    const handle = this.locate(req);
    return withWorkspaceLock(handle.path, async () => {
      const seen = await this.inspect(handle);
      switch (seen.state) {
        case "absent":
          await this.create(handle);
          return { handle, created: true };
        case "present":
          return { handle, created: false };
        case "missing":
          await this.recreate(handle, seen.record, seen.entry);
          return { handle, created: true };
        case "foreign":
          throw this.foreignError(handle, seen.mismatch);
      }
    });
  }

  async describe(handle: WorkspaceHandle): Promise<WorkspaceDescription> {
    checkHandle(this, handle);
    const seen = await this.inspect(handle);
    const detail: Record<string, string> = { ...(seen.record?.detail ?? {}) };
    if (seen.state === "present") detail.head = (await gitOk(this.git, handle.path, ["rev-parse", "HEAD"])).trim();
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
      if (seen.state !== "present") throw notProvisioned(handle.path, handle.cardId, seen.state === "missing");
      const ws = handle.path;
      const populated = await populatedSubmodules(this.git, ws);
      const untrusted = populated.length > 0 ? populatedSubmoduleMessage(ws, populated, "worktree") : null;
      return readEntryPoint(this.git, ws, handle.cardId, untrusted, opts);
    });
  }

  /**
   * The file's blob id and, when HEAD holds exactly those bytes at `relPath`,
   * HEAD. Only on a `present` worktree, under the hardened context and after
   * the populated-submodule check; a refusal is the note, with no other git
   * run. Writes nothing.
   */
  async fileCommit(handle: WorkspaceHandle, relPath: string): Promise<WorkspaceFileCommit> {
    checkHandle(this, handle);
    const seen = await this.inspect(handle);
    if (seen.state !== "present") {
      return { blob: null, commit: null, note: `no commit: workspace ${handle.path} is ${seen.state}` };
    }
    const untrusted = await this.untrustedWorktree(handle.path);
    if (untrusted !== null) return { blob: null, commit: null, note: untrusted };
    return headFileCommit(this.hardened, handle.path, relPath);
  }

  /**
   * Blob `blob`'s bytes, from the worktree when it is `present` and holds no
   * populated submodule (hardened context), else from the checkout. Runs only
   * `cat-file`; writes nothing.
   */
  async readBlob(handle: WorkspaceHandle, blob: string): Promise<WorkspaceBlobRead> {
    checkHandle(this, handle);
    const missing: string[] = [];
    const ws = handle.path;
    const seen = await this.inspect(handle);
    if (seen.state !== "present") {
      missing.push(`worktree ${ws}: ${seen.state === "foreign" ? "not a worktree nexus made" : "gone"}`);
    } else {
      const untrusted = await this.untrustedWorktree(ws);
      if (untrusted !== null) {
        missing.push(`worktree ${ws}: ${untrusted}`);
      } else {
        const read = await readBlobAt(this.hardened, ws, blob);
        if ("bytes" in read) return { bytes: read.bytes, from: ws };
        missing.push(`worktree ${ws}: ${read.why}`);
      }
    }
    const read = await readBlobAt(this.git, this.checkout, blob);
    if ("bytes" in read) return { bytes: read.bytes, from: this.checkout };
    missing.push(`checkout ${this.checkout}: ${read.why}`);
    return { missing };
  }

  /** The populated-submodule refusal for the worktree at `ws`, or null when nexus may run git there. */
  private async untrustedWorktree(ws: string): Promise<string | null> {
    const populated = await populatedSubmodules(this.hardened, ws);
    return populated.length > 0 ? populatedSubmoduleMessage(ws, populated, "worktree") : null;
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
      await resetWorkTree(this.git, ws, branch, { to, resetTo: result.detail.resetTo, restore });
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
   * The commit `start_point` names in the checkout now: the worktree shares
   * its object store, so nothing is fetched and nothing is written. Under the
   * workspace lock, after the populated-submodule check. `unmerged`: the
   * commits reachable from `opts.since` (default the card's branch) that
   * neither that commit nor the recorded base reaches.
   */
  async startPointTip(handle: WorkspaceHandle, opts?: { since?: string }): Promise<StartPointTip> {
    checkHandle(this, handle);
    const since = checkSince(opts, handle.path);
    return withWorkspaceLock(handle.path, async (): Promise<StartPointTip> => {
      const seen = await this.inspect(handle);
      if (seen.state === "foreign") throw this.foreignError(handle, seen.mismatch);
      if (seen.state !== "present") throw notProvisioned(handle.path, handle.cardId, seen.state === "missing");
      const { branch, baseCommit } = seen.record.detail;
      const ws = handle.path;
      const populated = await populatedSubmodules(this.git, ws);
      if (populated.length > 0) throw new WorkspaceError("untrusted", populatedSubmoduleMessage(ws, populated, "worktree"), ws);
      const commit = await resolveCommit(this.git, this.checkout, this.startPoint);
      if (commit === null) {
        throw new WorkspaceError(
          "invalid-config",
          `git-worktree config key "start_point": ${JSON.stringify(this.startPoint)} no longer names a commit in ${this.checkout}`,
        );
      }
      const tip = (await resolveCommit(this.git, ws, `refs/heads/${branch}`, true)) === null ? "HEAD" : `refs/heads/${branch}`;
      const unmerged = await commitsNotIn(this.git, ws, since ?? tip, [commit, baseCommit]);
      return { commit, startPoint: this.startPoint, source: "checkout", from: this.checkout, ref: this.startPoint, previousBase: baseCommit, unmerged };
    });
  }

  /**
   * What a reset discards: the changed and untracked paths `git status` and
   * `git clean -n` list (ignored files too, unless resetting to `to`), and the
   * commits on the card's branch since the target, `to` or the base. `reset`
   * and `previewReset` share it, so the two cannot disagree. Refuses a
   * worktree holding a populated submodule (`untrusted`) before running any git
   * in it but `ls-files`. With `restore`, checks the snapshot after that and
   * `to`, before anything changes (`snapshot-gone`), and leaves out of
   * `discarded` every path the restore puts back as it is now.
   */
  private async discoverReset(
    handle: WorkspaceHandle,
    to: string | null,
    restore: WorkspaceSnapshot | null,
    asBase = false,
  ): Promise<{ branch: string; record: WorkspaceRecord; result: ResetResult }> {
    const seen = await this.inspect(handle);
    if (seen.state === "foreign") throw this.foreignError(handle, seen.mismatch);
    if (seen.state !== "present") throw notProvisioned(handle.path, handle.cardId, seen.state === "missing");
    const { branch, baseCommit } = seen.record.detail;
    const ws = handle.path;
    const populated = await populatedSubmodules(this.git, ws);
    if (populated.length > 0) throw new WorkspaceError("untrusted", populatedSubmoduleMessage(ws, populated, "worktree"), ws);
    const target = to === null ? baseCommit : await resolveResetTo(this.git, ws, to);
    if (restore !== null) await verifySnapshot(this.git, ws, restore, target);

    const statusPaths = parseStatusPaths(await gitOk(this.git, ws, STATUS_ARGS));
    const cleanPaths = parseCleanPaths(await gitOk(this.git, ws, ["clean", to === null ? "-ffdxn" : "-ffdn"]));
    const discarded =
      restore === null
        ? sortedPaths([...statusPaths, ...cleanPaths])
        : await restoreDiscards(this.git, ws, restore, statusPaths, cleanPaths);

    const tip = await resolveCommit(this.git, ws, `refs/heads/${branch}`);
    const commits = await commitsSince(this.git, ws, target, tip);
    const detail: Record<string, string> = { baseCommit, resetTo: target, droppedCommits: String(commits.length) };
    if (restore !== null) detail.restoredFrom = restore.id;
    if (asBase) detail.newBase = target;
    return { branch, record: seen.record, result: { path: ws, discarded, commits, detail } };
  }

  /** A worktree shares the source checkout's branches: nothing here pushes. */
  async push(handle: WorkspaceHandle, _opts: PushOptions): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** A worktree shares the source checkout's branches: nexus does not rebase it. */
  async rebase(handle: WorkspaceHandle, _opts: RebaseOptions): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** A worktree shares the source checkout's branches: nothing here commits. */
  async commitFiles(handle: WorkspaceHandle, _relPaths: readonly string[], _message: string): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** Board files are copied into a git-clone only. */
  async refreshBoardFiles(handle: WorkspaceHandle, _files: readonly BoardFileCopy[]): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** A worktree shares the person's own checkout: nexus rewrites nothing there. */
  async applyCommitIdentity(handle: WorkspaceHandle): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** A worktree has no shelf: a parked card keeps it, as before. */
  async shelve(handle: WorkspaceHandle): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** Nothing is ever shelved here. */
  async unshelve(handle: WorkspaceHandle): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** `opts` is ignored: the card branch already lives in the source repository, so provisioning starts from it and teardown keeps it. */
  async teardown(handle: WorkspaceHandle, _opts?: TeardownOptions): Promise<TeardownResult> {
    checkHandle(this, handle);
    return withWorkspaceLock(handle.path, async (): Promise<TeardownResult> => {
      const seen = await this.inspect(handle);
      const ws = handle.path;
      if (seen.state === "absent") return { outcome: "absent", path: ws };
      if (seen.state === "foreign") {
        return { outcome: "refused", path: ws, reason: "foreign", message: seen.mismatch ?? foreignMessage(ws), paths: [] };
      }
      if (seen.entry?.locked) {
        return {
          outcome: "refused",
          path: ws,
          reason: "locked",
          message: `workspace ${ws} is a locked worktree; unlock it with \`git worktree unlock ${ws}\`, then tear it down again`,
          paths: [],
        };
      }

      if (seen.state === "present") {
        const populated = await populatedSubmodules(this.git, ws);
        if (populated.length > 0) {
          return {
            outcome: "refused",
            path: ws,
            reason: "untrusted",
            message: populatedSubmoduleMessage(ws, populated, "worktree"),
            paths: [],
          };
        }
        const changed = sortedPaths(parseStatusPaths(await gitOk(this.git, ws, STATUS_ARGS)));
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
        const removed = await runGit(this.git, this.checkout, ["worktree", "remove", ws]);
        if (removed.code !== 0) {
          return { outcome: "refused", path: ws, reason: "dirty", message: removed.stderr.trim(), paths: [] };
        }
      } else if (seen.entry !== null) {
        await gitOk(this.git, this.checkout, ["worktree", "remove", ws]);
      }

      const kept = await this.releaseBranch(seen.record);
      deleteRecord(this.base, handle.cardId);
      return { outcome: "removed", path: ws, kept };
    });
  }

  /** `absent` → a new worktree, with the record written first and removed again if git fails. */
  private async create(handle: WorkspaceHandle): Promise<void> {
    fs.mkdirSync(recordDir(this.base), { recursive: true });
    const sha = await resolveCommit(this.git, this.checkout, this.startPoint);
    if (sha === null) {
      throw new WorkspaceError(
        "invalid-config",
        `git-worktree config key "start_point": ${JSON.stringify(this.startPoint)} no longer names a commit in ${this.checkout}`,
      );
    }
    const branch = this.branchFor(handle.cardId);
    const existingTip = await resolveCommit(this.git, this.checkout, `refs/heads/${branch}`, true);
    const createdBranch = existingTip === null;
    const baseCommit = existingTip ?? sha;
    writeRecord(this.base, {
      version: 1,
      kind: this.kind,
      cardId: handle.cardId,
      path: handle.path,
      provisionedBy: handle.stage,
      provisionedAt: this.clock(),
      detail: {
        repo: this.checkout,
        branch,
        baseCommit,
        startPoint: this.startPoint,
        createdBranch: String(createdBranch),
      },
    });
    const args = createdBranch
      ? ["worktree", "add", "--quiet", "--no-track", "-b", branch, handle.path, sha]
      : ["worktree", "add", "--quiet", handle.path, branch];
    let result;
    try {
      result = await runGit(this.git, this.checkout, args);
    } catch (err) {
      deleteRecord(this.base, handle.cardId);
      throw err;
    }
    if (result.code !== 0) {
      deleteRecord(this.base, handle.cardId);
      if (createdBranch) await this.deleteBranchAt(branch, sha);
      throw gitFailed(this.git, this.checkout, args, result);
    }
  }

  /** `missing` → the worktree again, from the card's branch if it is still there, else from the recorded base. */
  private async recreate(handle: WorkspaceHandle, record: WorkspaceRecord, entry: WorktreeEntry | null): Promise<void> {
    if (entry !== null) await gitOk(this.git, this.checkout, ["worktree", "remove", handle.path]);
    const { branch, baseCommit } = record.detail;
    const exists = (await resolveCommit(this.git, this.checkout, `refs/heads/${branch}`, true)) !== null;
    const args = exists
      ? ["worktree", "add", "--quiet", handle.path, branch]
      : ["worktree", "add", "--quiet", "--no-track", "-b", branch, handle.path, baseCommit];
    await gitOk(this.git, this.checkout, args);
  }

  /**
   * Deletes the card's branch only when this provider created it, it is not
   * checked out anywhere, and no commit on it would be lost; otherwise says why it was kept.
   */
  private async releaseBranch(record: WorkspaceRecord): Promise<string[]> {
    const { branch, baseCommit, startPoint, createdBranch } = record.detail;
    const ref = `refs/heads/${branch}`;
    const tip = await resolveCommit(this.git, this.checkout, ref, true);
    if (tip === null) return [];
    if (createdBranch !== "true") return [`branch ${branch} kept: it existed before this workspace`];

    const elsewhere = (await this.worktrees()).find((e) => e.branch === ref);
    if (elsewhere) return [`branch ${branch} kept: it is checked out at ${elsewhere.path}`];

    const startNow = startPoint.startsWith("-") ? null : await resolveCommit(this.git, this.checkout, startPoint);
    let safe = tip === baseCommit;
    if (!safe && startNow !== null) {
      const anc = await runGit(this.git, this.checkout, ["merge-base", "--is-ancestor", tip, startNow]);
      if (anc.code !== 0 && anc.code !== 1) throw gitFailed(this.git, this.checkout, ["merge-base", "--is-ancestor", tip, startNow], anc);
      safe = anc.code === 0;
    }
    if (safe) {
      await gitOk(this.git, this.checkout, ["update-ref", "-d", ref, tip]);
      return [];
    }
    const from = startNow ?? baseCommit;
    const n = Number((await gitOk(this.git, this.checkout, ["rev-list", "--count", `${from}..${tip}`])).trim());
    return [`branch ${branch} kept: ${n} commit(s) not reachable from ${startPoint}`];
  }

  /** Undoes a branch a failed `worktree add -b` left behind, if it still points where this attempt put it. */
  private async deleteBranchAt(branch: string, sha: string): Promise<void> {
    const ref = `refs/heads/${branch}`;
    if ((await resolveCommit(this.git, this.checkout, ref, true)) === sha) {
      await runGit(this.git, this.checkout, ["update-ref", "-d", ref, sha]);
    }
  }

  private async worktrees(): Promise<WorktreeEntry[]> {
    return parseWorktreeList(await gitOk(this.git, this.checkout, ["worktree", "list", "--porcelain", "-z"]));
  }

  private async inspect(handle: WorkspaceHandle): Promise<Inspection> {
    const record = readRecord(this.base, handle.cardId);
    const st = lstatOrNull(handle.path);
    const entry = (await this.worktrees()).find((e) => realPathOf(e.path) === handle.path) ?? null;
    if (record === null) {
      return st === null && entry === null
        ? { state: "absent", record: null, entry: null }
        : { state: "foreign", record: null, mismatch: null, entry };
    }
    const mismatch = recordMismatch(record, [
      ["kind", this.kind],
      ["path", handle.path],
      ["repo", this.checkout],
      ["branch", this.branchFor(handle.cardId)],
    ]);
    if (mismatch !== null) return { state: "foreign", record, mismatch, entry };
    if (st === null) return { state: "missing", record, entry };
    // A directory with a record but no worktree registered there is not one this provider can vouch for.
    if (!st.isDirectory() || entry === null) return { state: "foreign", record, mismatch: null, entry };
    // Nor is one whose `.git` file (which a capsule can rewrite) names any gitdir but the admin directory git registers for this path.
    if (!this.gitdirIsOurs(handle.path)) return { state: "foreign", record, mismatch: null, entry };
    return { state: "present", record, entry };
  }

  /**
   * Whether `<ws>/.git` is a regular file whose `gitdir:` names exactly the admin
   * directory git registers for `ws`: the one entry of `<commonDir>/worktrees`
   * whose `gitdir` file holds `<ws>/.git`, the registration `git worktree list`
   * reads. Reads files only.
   */
  private gitdirIsOurs(ws: string): boolean {
    const dotGit = path.join(ws, ".git");
    if (!lstatOrNull(dotGit)?.isFile()) return false;
    let text: string;
    try {
      text = fs.readFileSync(dotGit, "utf8");
    } catch {
      return false;
    }
    const m = /^gitdir: (.+)$/.exec(text.replace(/\n$/, ""));
    if (m === null) return false;
    const claimed = realPathOf(path.resolve(ws, m[1]));

    const admin = path.join(this.commonDir, "worktrees");
    let ids: string[];
    try {
      ids = fs.readdirSync(admin);
    } catch {
      return false;
    }
    const registered: string[] = [];
    for (const id of ids) {
      const entry = path.join(admin, id);
      let target: string;
      try {
        target = fs.readFileSync(path.join(entry, "gitdir"), "utf8").replace(/\r?\n$/, "");
      } catch {
        continue;
      }
      // A relative `gitdir` file (`worktree.useRelativePaths`) is relative to its admin directory.
      if (realPathOf(path.dirname(path.resolve(entry, target))) === ws) registered.push(entry);
    }
    return registered.length === 1 && realPathOf(registered[0]) === claimed;
  }

  private foreignError(handle: WorkspaceHandle, mismatch: string | null): WorkspaceError {
    if (mismatch !== null) return new WorkspaceError("config-mismatch", mismatch, handle.path);
    return new WorkspaceError("foreign", foreignMessage(handle.path), handle.path);
  }
}

