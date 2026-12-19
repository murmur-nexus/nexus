// The `tmpdir` provider: a plain directory per card under a root outside the
// project, `<root>/<cardId>`, mode 0700.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import { foreignMessage, notProvisioned, WorkspaceError } from "./errors.js";
import { checkHandle, checkRequest, isInside, lstatOrNull, readConfigStrings, realPathOf, resolveConfigPath, sortedPaths } from "./paths.js";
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
  TeardownOptions,
  TeardownResult,
  WorkspaceContext,
  WorkspaceDescription,
  WorkspaceHandle,
  WorkspaceProvider,
  WorkspaceRequest,
} from "./types.js";

const CONFIG_KEYS = ["root"] as const;

/** `<os.tmpdir()>/nexus-transit-workspaces/<basename>-<first 12 hex of sha256(real project dir)>`. */
export function defaultDirectoryRoot(projectDir: string): string {
  const real = fs.realpathSync(projectDir);
  const hash = createHash("sha256").update(real).digest("hex").slice(0, 12);
  return path.join(os.tmpdir(), "nexus-transit-workspaces", `${path.basename(real)}-${hash}`);
}

type Inspection =
  | { state: "absent"; record: null }
  | { state: "foreign"; record: WorkspaceRecord | null; mismatch: string | null }
  | { state: "present" | "missing"; record: WorkspaceRecord };

export class DirectoryProvider implements WorkspaceProvider {
  readonly kind = "tmpdir" as const;
  /** Real path of the root the workspaces and `.nexus-transit` live in. */
  readonly root: string;
  private readonly clock: () => number;

  private constructor(root: string, ctx: WorkspaceContext) {
    this.root = root;
    this.clock = ctx.clock ?? Date.now;
  }

  /** Reads `config` (only `root`) and refuses a root inside the project directory. Writes nothing. */
  static async create(config: Record<string, unknown>, ctx: WorkspaceContext): Promise<DirectoryProvider> {
    const cfg = readConfigStrings("tmpdir", config, CONFIG_KEYS);
    const projectDir = realPathOf(ctx.projectDir);
    const root = cfg.root === undefined ? realPathOf(defaultDirectoryRoot(projectDir)) : resolveConfigPath(cfg.root, projectDir);
    if (isInside(root, projectDir)) {
      throw new WorkspaceError(
        "inside-checkout",
        `tmpdir root ${root} is inside the project directory ${projectDir}; workspaces must live outside it`,
        root,
      );
    }
    return new DirectoryProvider(root, ctx);
  }

  locate(req: WorkspaceRequest): WorkspaceHandle {
    checkRequest(req);
    return { kind: this.kind, cardId: req.cardId, stage: req.stage, path: path.join(this.root, req.cardId) };
  }

  /** `opts` is ignored: a directory keeps no history to keep or start from. */
  async provision(req: WorkspaceRequest, _opts?: ProvisionOptions): Promise<ProvisionResult> {
    const handle = this.locate(req);
    return withWorkspaceLock(handle.path, async () => {
      const seen = this.inspect(handle);
      switch (seen.state) {
        case "absent": {
          fs.mkdirSync(recordDir(this.root), { recursive: true, mode: 0o700 });
          writeRecord(this.root, {
            version: 1,
            kind: this.kind,
            cardId: handle.cardId,
            path: handle.path,
            provisionedBy: handle.stage,
            provisionedAt: this.clock(),
            detail: {},
          });
          try {
            fs.mkdirSync(handle.path, { mode: 0o700 });
          } catch (err) {
            deleteRecord(this.root, handle.cardId);
            throw new WorkspaceError("provider-failed", `cannot create workspace ${handle.path}: ${(err as Error).message}`, handle.path, {
              cause: err,
            });
          }
          return { handle, created: true };
        }
        case "present":
          return { handle, created: false };
        case "missing":
          fs.mkdirSync(handle.path, { mode: 0o700 });
          return { handle, created: true };
        case "foreign":
          throw this.foreignError(handle, seen.mismatch);
      }
    });
  }

  async describe(handle: WorkspaceHandle): Promise<WorkspaceDescription> {
    checkHandle(this, handle);
    const seen = this.inspect(handle);
    return {
      kind: this.kind,
      cardId: handle.cardId,
      path: handle.path,
      state: seen.state,
      provisionedBy: seen.record?.provisionedBy ?? null,
      provisionedAt: seen.record?.provisionedAt ?? null,
      detail: {},
    };
  }

  /** A plain directory has no revisions to reset to, and nothing to save: `opts.keep` is ignored. */
  async entryPoint(handle: WorkspaceHandle, _opts?: EntryPointOptions): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** A plain directory keeps no history of a file's bytes. */
  async fileCommit(handle: WorkspaceHandle, _relPath: string): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** A plain directory keeps no objects to read. */
  async readBlob(handle: WorkspaceHandle, _blob: string): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** Removes every entry; `opts` (`asBase` too) is ignored, as there is nothing to reset to. */
  async reset(handle: WorkspaceHandle, _opts?: ResetOptions): Promise<ResetResult> {
    checkHandle(this, handle);
    return withWorkspaceLock(handle.path, async () => {
      const { names, result } = this.discoverReset(handle);
      for (const name of names) fs.rmSync(path.join(handle.path, name), { recursive: true, force: false });
      return result;
    });
  }

  async previewReset(handle: WorkspaceHandle, _opts?: ResetOptions): Promise<ResetResult> {
    checkHandle(this, handle);
    return withWorkspaceLock(handle.path, async () => this.discoverReset(handle).result);
  }

  /** What a reset removes: every entry of the workspace. `reset` and `previewReset` share it. */
  private discoverReset(handle: WorkspaceHandle): { names: string[]; result: ResetResult } {
    const seen = this.inspect(handle);
    if (seen.state === "foreign") throw this.foreignError(handle, seen.mismatch);
    if (seen.state !== "present") throw notProvisioned(handle.path, handle.cardId, seen.state === "missing");
    const names = fs.readdirSync(handle.path);
    return { names, result: { path: handle.path, discarded: sortedPaths(names), commits: [], detail: {} } };
  }

  /** A plain directory has no revisions, so no start point to reset to. */
  async startPointTip(handle: WorkspaceHandle, _opts?: { since?: string }): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** A plain directory: nothing here pushes. */
  async push(handle: WorkspaceHandle, _opts: PushOptions): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** A plain directory has no revisions to rebase. */
  async rebase(handle: WorkspaceHandle, _opts: RebaseOptions): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** A plain directory keeps no history to record files in. */
  async commitFiles(handle: WorkspaceHandle, _relPaths: readonly string[], _message: string): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** Board files are copied into a git-clone only. */
  async refreshBoardFiles(handle: WorkspaceHandle, _files: readonly BoardFileCopy[]): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** A plain directory keeps no history to rewrite. */
  async applyCommitIdentity(handle: WorkspaceHandle): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** A plain directory has no shelf: a parked card keeps it. */
  async shelve(handle: WorkspaceHandle): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** Nothing is ever shelved here. */
  async unshelve(handle: WorkspaceHandle): Promise<null> {
    checkHandle(this, handle);
    return null;
  }

  /** `opts` is ignored: a directory keeps no history to keep or start from. */
  async teardown(handle: WorkspaceHandle, _opts?: TeardownOptions): Promise<TeardownResult> {
    checkHandle(this, handle);
    return withWorkspaceLock(handle.path, async (): Promise<TeardownResult> => {
      const seen = this.inspect(handle);
      switch (seen.state) {
        case "absent":
          return { outcome: "absent", path: handle.path };
        case "foreign":
          return {
            outcome: "refused",
            path: handle.path,
            reason: "foreign",
            message: seen.mismatch ?? foreignMessage(handle.path),
            paths: [],
          };
        case "present":
          fs.rmSync(handle.path, { recursive: true, force: false });
          deleteRecord(this.root, handle.cardId);
          return { outcome: "removed", path: handle.path, kept: [] };
        case "missing":
          deleteRecord(this.root, handle.cardId);
          return { outcome: "removed", path: handle.path, kept: [] };
      }
    });
  }

  private inspect(handle: WorkspaceHandle): Inspection {
    const record = readRecord(this.root, handle.cardId);
    const st = lstatOrNull(handle.path);
    if (record === null) return st === null ? { state: "absent", record: null } : { state: "foreign", record: null, mismatch: null };
    const mismatch = recordMismatch(record, [
      ["kind", this.kind],
      ["path", handle.path],
    ]);
    if (mismatch !== null) return { state: "foreign", record, mismatch };
    if (st === null) return { state: "missing", record };
    if (!st.isDirectory()) return { state: "foreign", record, mismatch: null };
    return { state: "present", record };
  }

  private foreignError(handle: WorkspaceHandle, mismatch: string | null): WorkspaceError {
    if (mismatch !== null) return new WorkspaceError("config-mismatch", mismatch, handle.path);
    return new WorkspaceError("foreign", foreignMessage(handle.path), handle.path);
  }
}
