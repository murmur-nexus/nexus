// The triggers of one work folder: one TOML file each under `.nexus/<words>/`, and a
// lease file beside them that says which process runs each one.
//
// The lease file is the board's kind "waits" (src/transit/board/waitLeases.ts, where its
// SQL lives with all other board SQL): opened with the board's own machinery
// (openSqliteFile) and claimed by the board's rule: one permanent row per trigger whose
// fence only rises, a claim that is one guarded UPDATE … RETURNING in a BEGIN IMMEDIATE
// transaction (CLAIM_GUARD), live meaning `holder IS NOT NULL AND expires_at >= now`,
// and busy meaning "not claimed, retry".
//
// Every write to a trigger file happens inside one BEGIN IMMEDIATE transaction on the
// lease file: check the guard, read the file, apply the change, seal it when the
// writer may, write `t<n>.toml.tmp`, fsync it and rename it over the file. The
// transaction orders writers across processes; the rename means a reader, who takes no
// lock, always reads a whole file. A holder's write is fenced (its runner id, its
// fence, and an unexpired lease), so a runner that lost its lease writes nothing, and a
// fire is written only by the live holder. A control change (cancel, refuse, approve,
// renew, shownAt, a wake note, taking a pending wake) is written by any process, and an
// end releases the lease, which fails the holder's next fenced write.
//
// The folder is the capsule's to write too, so nothing found there is trusted: a link
// where `.nexus` or the trigger folder should be refuses the folder, a file is read only
// when its name is a trigger file's, it is a regular file reached without following a
// link, and it is small, and an unreadable file is never rewritten or deleted.
//
// Each public method pins the folder once (src/triggers/pinnedFolder.ts) and does every
// trigger-file read, write, rename and unlink through that pin, so a folder swapped for
// a link after the pin is never reached. The lease file is the exception: better-sqlite3
// opens only by path, so it is opened by path just after checking that the folder at
// that path is still the pinned one and the file is absent or a regular file.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isBusyError } from "../transit/board/busy.js";
import { WaitLeaseFile, type WaitLease } from "../transit/board/waitLeases.js";
import {
  TRIGGER_FILE_MAX_BYTES,
  decodeTriggerFile,
  encodeTriggerFile,
  idOfFileName,
  triggerFileName,
  type TriggerApproval,
} from "./file.js";
import { TRIGGER_LIMITS, isLive, type TriggerRecord, type TriggerRunBy } from "./record.js";
import { PinnedFolder, TriggerFolderRefused, type PinnedFolderInternals } from "./pinnedFolder.js";
import { sealRecord, verifySeal, type ApprovalKey } from "./seal.js";
import { TRIGGER_DIR, busyFolder, folderRefused } from "./words.js";

export { TriggerFolderRefused } from "./pinnedFolder.js";

/** The folder's parts under the work folder. */
const FOLDER_PARTS = TRIGGER_DIR.split(path.sep);
const IGNORE_FILE = ".gitignore";
const IGNORE_TEXT = "*\n";

/** Lease timing: a takeover is visible within a minute, and a scan reads a handful of small files. */
export const TRIGGER_LEASE = { ttlMs: 30_000, heartbeatMs: 10_000, scanMs: 1_000 } as const;

export interface TriggerLeaseTiming {
  ttlMs: number;
  heartbeatMs: number;
  scanMs: number;
}

/** The lease file's name in the trigger folder. */
const LEASE_FILE_NAME = "leases.sqlite";

/** A process that may hold leases: a nexus window or a transit daemon. */
export interface RunnerIdentity {
  /** `win_<32 hex>` for a window, `dmn_<32 hex>` for a daemon. */
  id: string;
  kind: "window" | "daemon";
  pid: number;
  host: string;
}

/** The `by` of what a shell writes; a shell never holds a lease. */
export const SHELL_RUNNER_ID = "cli";

export type TriggerLease = WaitLease;

/** The liveness rule: the exact negation of the claim guard. */
export function isTriggerLeaseLive(lease: TriggerLease | undefined, now: number): boolean {
  return lease !== undefined && lease.holder !== null && lease.expiresAt !== null && lease.expiresAt >= now;
}

/** What proves a runner holds a trigger: its id and the fence its claim returned. */
export interface LeaseToken {
  id: string;
  runner: string;
  fence: number;
}

type FolderEntry =
  | { id: string; file: string; record: TriggerRecord; approval: TriggerApproval | null; sealed: boolean | null; unreadable?: undefined }
  | { id: string; file: string; unreadable: string; record?: undefined };

interface FolderRead {
  /** Every trigger file, in id order. */
  entries: FolderEntry[];
  leases: Map<string, TriggerLease>;
}

/**
 * Whether a write seals the record: `always` (a person's add or approval), `if-verified`
 * (any other write by a process that reads the key: it keeps a seal that held), or
 * `never` (a shell).
 */
export type SealMode = "always" | "if-verified" | "never";

type WriteRefusal = "stale" | "changed" | "skipped" | "gone" | "unreadable" | "busy";
type WriteOutcome = { ok: true; record: TriggerRecord } | { ok: false; reason: WriteRefusal; record?: TriggerRecord };

/** Context a change sees inside the transaction. */
interface ChangeContext {
  lease: TriggerLease | null;
  /** Whether the file verified before this change. */
  sealed: boolean;
}

/** A change to a record, applied to the file's current value in the transaction; false leaves the file as it is. */
export type TriggerChange = (record: TriggerRecord, ctx: ChangeContext) => boolean | void;

type ClaimOutcome =
  | { claimed: true; token: LeaseToken; record: TriggerRecord }
  | { claimed: false; reason: "held" | "busy" | "not-runnable" | "gone"; record?: TriggerRecord };

export interface TriggerStoreOptions {
  key: ApprovalKey | null;
  busyTimeoutMs?: number;
  /**
   * @internal The lease race test's control: a claim guard of `1`, and writes and
   * heartbeats not fenced. `pin`: the folder race tests' seams.
   */
  internals?: { claimGuard?: string; fenced?: boolean; pin?: PinnedFolderInternals };
}

class Abort<T> {
  constructor(readonly value: T) {}
}

/** Who runs `record`, from its lease, as seen by `me` (null: a shell). `sealed` null: not known (no key here). */
export function runByOf(
  record: TriggerRecord,
  sealed: boolean | null,
  lease: TriggerLease | undefined,
  me: RunnerIdentity | null,
  now: number,
  host: string = os.hostname(),
): TriggerRunBy | null {
  if (record.state === "awaiting-approval") return { kind: "awaiting" };
  if (record.state !== "waiting") return null;
  if (sealed === false) return { kind: "changed" };
  if (lease && isTriggerLeaseLive(lease, now)) {
    if (me && lease.holder === me.id) return { kind: "this-window" };
    const other = lease.holderHost !== null && lease.holderHost !== host ? lease.holderHost : null;
    return { kind: lease.holderKind === "daemon" ? "daemon" : "window", pid: lease.holderPid, host: other };
  }
  return { kind: "paused", scope: record.scope };
}

/** Keeps the first entry and the newest after it, so a long-running clock's file stays small. */
function trimHistory(record: TriggerRecord): void {
  const max = TRIGGER_LIMITS.historyMax;
  if (record.history.length > max) record.history = [record.history[0], ...record.history.slice(-(max - 1))];
}

export class TriggerStore {
  /** `<workdir>/.nexus/<words>`. */
  readonly dir: string;
  private db: WaitLeaseFile | null = null;
  private closed = false;

  private constructor(
    readonly workdir: string,
    private readonly options: TriggerStoreOptions,
  ) {
    this.dir = path.join(workdir, TRIGGER_DIR);
  }

  /** The store of `workdir`, or why its folder is refused. Reads; writes nothing. */
  static open(workdir: string, options: TriggerStoreOptions): TriggerStore | { refused: string } {
    const store = new TriggerStore(path.resolve(workdir), options);
    try {
      store.pinned(false, () => undefined);
    } catch (err) {
      if (err instanceof TriggerFolderRefused) return { refused: err.message };
      throw err;
    }
    return store;
  }

  get key(): ApprovalKey | null {
    return this.options.key;
  }

  /**
   * Runs `fn` with the folder pinned, or with null when it does not exist (only without
   * `create`; with it, missing parts are made). Throws TriggerFolderRefused for a link or
   * a non-folder. The pin is closed when `fn` returns.
   */
  private pinned<T>(create: boolean, fn: (pin: PinnedFolder | null) => T): T {
    const opened = PinnedFolder.open(this.workdir, FOLDER_PARTS, { create, internals: this.options.internals?.pin });
    if ("refused" in opened) throw new TriggerFolderRefused(opened.refused);
    if ("missing" in opened) return fn(null);
    try {
      return fn(opened);
    } finally {
      opened.close();
    }
  }

  /** The folder's `.gitignore`: a regular file holding `*`, made again when it is anything else. */
  private ensureIgnore(pin: PinnedFolder): void {
    const stat = pin.lstat(IGNORE_FILE);
    if (stat?.isFile()) {
      const bytes = pin.readSmall(IGNORE_FILE, 64);
      if (Buffer.isBuffer(bytes) && bytes.toString("utf8") === IGNORE_TEXT) return;
    }
    if (stat) {
      if (stat.isDirectory()) pin.rmdirEmpty(IGNORE_FILE);
      else {
        try {
          pin.unlink(IGNORE_FILE);
        } catch {
          // gone already
        }
      }
    }
    try {
      pin.createExclusive(IGNORE_FILE, IGNORE_TEXT, 0o644);
    } catch (err) {
      // Another writer made it between the two steps.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }

  /** Whether the folder exists (a window or daemon reads only a folder that does). */
  exists(): boolean {
    return this.pinned(false, (pin) => pin !== null);
  }

  private leaseFile(): string {
    return path.join(this.dir, LEASE_FILE_NAME);
  }

  /**
   * The lease file's connection, opened (and with `create`, made) on first need; null
   * when there is none yet. It is opened by path: first the folder at that path must be
   * the pinned one, and the file absent or a regular file.
   */
  private connection(pin: PinnedFolder | null, create: boolean): WaitLeaseFile | null {
    if (this.closed) throw new TypeError("this store is closed");
    if (this.db) return this.db;
    if (pin === null) return null;
    let dirStat: fs.Stats | null = null;
    try {
      dirStat = fs.lstatSync(this.dir);
    } catch {
      dirStat = null;
    }
    if (dirStat === null || !dirStat.isDirectory() || dirStat.dev !== pin.dev || dirStat.ino !== pin.ino) {
      throw new TriggerFolderRefused(folderRefused(this.dir));
    }
    const file = this.leaseFile();
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(file);
    } catch {
      stat = null;
    }
    if (stat === null && !create) return null;
    if (stat !== null && !stat.isFile()) throw new TriggerFolderRefused(folderRefused(file));
    const { pin: _pin, ...lease } = this.options.internals ?? {};
    this.db = WaitLeaseFile.open(file, { busyTimeoutMs: this.options.busyTimeoutMs ?? 1000, ...lease });
    return this.db;
  }

  /** Runs `fn` in a BEGIN IMMEDIATE transaction; an Abort rolls it back and returns its value. */
  private tx<T>(fn: () => T): T {
    try {
      return this.db!.transaction(fn);
    } catch (err) {
      if (err instanceof Abort) return err.value as T;
      throw err;
    }
  }

  private fileOf(id: string): string {
    return path.join(this.dir, triggerFileName(id));
  }

  /** One file, read and decoded through the pin; null when it is not there (or there is no folder). */
  private readOne(pin: PinnedFolder | null, id: string): FolderEntry | null {
    if (pin === null) return null;
    const file = this.fileOf(id);
    const bytes = pin.readSmall(triggerFileName(id), TRIGGER_FILE_MAX_BYTES);
    if (bytes === null) return null;
    if (!Buffer.isBuffer(bytes)) return { id, file, unreadable: bytes.unreadable };
    const decoded = decodeTriggerFile(bytes.toString("utf8"), triggerFileName(id));
    if ("unreadable" in decoded) return { id, file, unreadable: decoded.unreadable };
    return { id, file, record: decoded.record, approval: decoded.approval, sealed: this.verify(decoded.record, decoded.approval) };
  }

  /** Whether the seal holds; null when no key can be read here (a shell without one). */
  private verify(record: TriggerRecord, approval: TriggerApproval | null): boolean | null {
    const key = this.options.key;
    if (!key) return null;
    let bytes: Buffer | null;
    try {
      bytes = key.get(false);
    } catch {
      return null;
    }
    // No key file yet: nothing was sealed with one.
    if (bytes === null) return false;
    return verifySeal(bytes, record, approval);
  }

  private ids(pin: PinnedFolder | null): string[] {
    if (pin === null) return [];
    let names: string[];
    try {
      names = pin.readdir();
    } catch (err) {
      if (err instanceof TriggerFolderRefused) throw err;
      return [];
    }
    return names
      .map(idOfFileName)
      .filter((id): id is string => id !== null)
      .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  }

  /**
   * Every trigger file and every lease. A folder that does not exist reads as empty and
   * nothing is made; a folder with trigger files and no lease file gets one.
   */
  read(): FolderRead {
    return this.pinned(false, (pin) => {
      if (pin === null) return { entries: [], leases: new Map() };
      const ids = this.ids(pin);
      const entries = ids.map((id) => this.readOne(pin, id)).filter((e): e is FolderEntry => e !== null);
      const leases = new Map<string, TriggerLease>();
      const db = this.connection(pin, entries.length > 0);
      if (db) for (const lease of db.all()) leases.set(lease.id, lease);
      return { entries, leases };
    });
  }

  private lease(id: string): TriggerLease | null {
    return this.db!.get(id);
  }

  private ensureRow(id: string): void {
    this.db!.ensureRow(id);
  }

  /** Writes the record, sealed or not, as tmp + fsync + rename, through the pin. */
  private writeFile(pin: PinnedFolder | null, record: TriggerRecord, approval: TriggerApproval | null): void {
    if (pin === null) throw new TriggerFolderRefused(folderRefused(this.dir));
    trimHistory(record);
    const name = triggerFileName(record.id);
    const tmp = `${name}.tmp`;
    try {
      pin.unlink(tmp);
    } catch (err) {
      if (err instanceof TriggerFolderRefused) throw err;
      // none left over
    }
    pin.createExclusive(tmp, encodeTriggerFile(record, approval), 0o644);
    pin.rename(tmp, name);
  }

  private sealFor(mode: SealMode, sealedBefore: boolean, record: TriggerRecord, now: number): TriggerApproval | null {
    if (mode === "never") return null;
    if (mode === "if-verified" && !sealedBefore) return null;
    const key = this.options.key?.get(true);
    if (!key) throw new Error("no approval key to seal with");
    return sealRecord(key, record, now);
  }

  /** Releases the lease of an ended record in the same transaction, so its holder's next fenced write fails. */
  private releaseIfEnded(record: TriggerRecord): void {
    if (isLive(record)) return;
    this.db!.releaseAny(record.id);
  }

  /**
   * Adds a trigger: makes the folder (and its `.gitignore` and lease file) when missing,
   * takes the next id from the counter, writes the file `build` returns, sealed when
   * `seal`, and with `claim`, claims its lease for that runner in the same transaction
   * (`onClaim` adds the claim to the record before it is written).
   */
  add(options: {
    now: number;
    build: (id: number, folder: readonly TriggerRecord[]) => TriggerRecord | { refused: string };
    seal: boolean;
    claim?: { runner: RunnerIdentity; ttlMs: number; onClaim: (record: TriggerRecord) => void } | null;
  }): { record: TriggerRecord; token: LeaseToken | null } | { refused: string } {
    return this.pinned(true, (pin) => {
      if (pin === null) throw new TriggerFolderRefused(folderRefused(this.dir));
      this.ensureIgnore(pin);
      this.connection(pin, true);
      try {
        return this.tx(() => {
          const ids = this.ids(pin);
          const folder = ids.map((id) => this.readOne(pin, id)).flatMap((e) => (e?.record ? [e.record] : []));
          const highest = ids.reduce((max, id) => Math.max(max, Number(id.slice(1))), 0);
          const next = this.db!.nextId();
          // A lease file made again beside older files must not hand out their ids.
          const n = Math.max(next, highest + 1);
          const built = options.build(n, folder);
          if ("refused" in built) throw new Abort(built);
          this.db!.setNextId(n + 1);
          const record = structuredClone(built);
          this.ensureRow(record.id);
          let token: LeaseToken | null = null;
          if (options.claim) {
            const { runner, ttlMs } = options.claim;
            const fence = this.db!.claim(record.id, runner, options.now, ttlMs);
            if (fence !== null) {
              token = { id: record.id, runner: runner.id, fence };
              options.claim.onClaim(record);
            }
          }
          const approval = options.seal ? this.sealFor("always", true, record, options.now) : null;
          this.writeFile(pin, record, approval);
          return { record, token };
        });
      } catch (err) {
        if (isBusyError(err)) return { refused: busyFolder(this.dir) };
        throw err;
      }
    });
  }

  /**
   * Claims `id` for `runner`: the row is made when missing, and the guarded UPDATE
   * decides. Then, in the same transaction, the file is read again: when it is not
   * waiting, not sealed, or `admit` says no, nothing is claimed. `change` (the pickup)
   * is applied and written, sealed, and an end it makes releases the lease again.
   * A folder refused under the claim reads as gone.
   */
  claim(
    id: string,
    runner: RunnerIdentity,
    now: number,
    ttlMs: number,
    admit: (record: TriggerRecord) => boolean,
    change: TriggerChange,
  ): ClaimOutcome {
    return this.refusedAs<ClaimOutcome>({ claimed: false, reason: "gone" }, () =>
      this.pinned(false, (pin): ClaimOutcome => {
        if (!this.connection(pin, false)) return { claimed: false, reason: "gone" };
        try {
          return this.tx((): ClaimOutcome => {
            this.ensureRow(id);
            const fence = this.db!.claim(id, runner, now, ttlMs);
            if (fence === null) return { claimed: false, reason: "held" };
            const entry = this.readOne(pin, id);
            if (!entry) throw new Abort<ClaimOutcome>({ claimed: false, reason: "gone" });
            if (!entry.record) throw new Abort<ClaimOutcome>({ claimed: false, reason: "not-runnable" });
            const record = structuredClone(entry.record);
            if (record.state !== "waiting" || entry.sealed !== true || !admit(record)) {
              throw new Abort<ClaimOutcome>({ claimed: false, reason: "not-runnable", record: entry.record });
            }
            const lease = this.lease(id);
            if (change(record, { lease, sealed: true }) !== false) {
              this.releaseIfEnded(record);
              this.writeFile(pin, record, this.sealFor("if-verified", true, record, now));
            }
            return { claimed: true, token: { id, runner: runner.id, fence }, record };
          });
        } catch (err) {
          if (isBusyError(err)) return { claimed: false, reason: "busy" };
          throw err;
        }
      }),
    );
  }

  /** `fn`'s value, or `value` when the folder is refused under it (a write from a timer must not throw for that). */
  private refusedAs<T>(value: T, fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof TriggerFolderRefused) return value;
      throw err;
    }
  }

  /** The open lease file, or (pinning the folder for the check) the one there; null when there is none. */
  private existingConnection(): WaitLeaseFile | null {
    if (this.closed) throw new TypeError("this store is closed");
    return this.db ?? this.refusedAs<WaitLeaseFile | null>(null, () => this.pinned(false, (pin) => this.connection(pin, false)));
  }

  /** Extends the lease while `token` still holds it; false when it does not. */
  heartbeat(token: LeaseToken, now: number, ttlMs: number): boolean {
    const db = this.existingConnection();
    if (!db) return false;
    try {
      return db.heartbeat(token.id, token.runner, token.fence, now, ttlMs);
    } catch (err) {
      if (isBusyError(err)) return true; // not extended this time; the next beat tries again
      throw err;
    }
  }

  /** Lets the lease go without touching the file (a file that no longer verifies). */
  releaseLease(token: LeaseToken): boolean {
    const db = this.existingConnection();
    if (!db) return false;
    try {
      return db.release(token.id, token.runner, token.fence);
    } catch (err) {
      if (isBusyError(err)) return false;
      throw err;
    }
  }

  private holds(token: LeaseToken, now: number): boolean {
    return this.db!.holds(token.id, token.runner, token.fence, now);
  }

  /**
   * A holder's write: only while `token` is the live lease. The file must still verify
   * (a holder never seals a record someone changed); it is sealed again after `change`.
   * With `release`, the lease is let go in the same transaction; an end always lets it go.
   * A folder refused under the write reads as gone.
   */
  writeHeld(token: LeaseToken, now: number, change: TriggerChange, options: { release?: boolean } = {}): WriteOutcome {
    return this.refusedAs<WriteOutcome>({ ok: false, reason: "gone" }, () =>
      this.pinned(false, (pin): WriteOutcome => {
        if (!this.connection(pin, false)) return { ok: false, reason: "gone" };
        try {
          return this.tx((): WriteOutcome => {
            if (!this.holds(token, now)) return { ok: false, reason: "stale" };
            const entry = this.readOne(pin, token.id);
            if (!entry) return { ok: false, reason: "gone" };
            if (!entry.record) return { ok: false, reason: "unreadable" };
            if (entry.sealed !== true) return { ok: false, reason: "changed", record: entry.record };
            const record = structuredClone(entry.record);
            if (change(record, { lease: this.lease(token.id), sealed: true }) === false) return { ok: false, reason: "skipped", record: entry.record };
            if (options.release) {
              this.db!.releaseAny(token.id);
            } else {
              this.releaseIfEnded(record);
            }
            this.writeFile(pin, record, this.sealFor("if-verified", true, record, now));
            return { ok: true, record };
          });
        } catch (err) {
          if (isBusyError(err)) return { ok: false, reason: "busy" };
          throw err;
        }
      }),
    );
  }

  /**
   * A control change, by any process: guarded only by the transaction. An end releases
   * the lease. `seal` says whether the result is sealed.
   */
  control(id: string, now: number, change: TriggerChange, seal: SealMode): WriteOutcome {
    return this.pinned(false, (pin): WriteOutcome => {
      if (pin === null || !this.connection(pin, true)) return { ok: false, reason: "gone" };
      try {
        return this.tx((): WriteOutcome => {
          const entry = this.readOne(pin, id);
          if (!entry) return { ok: false, reason: "gone" };
          if (!entry.record) return { ok: false, reason: "unreadable" };
          const record = structuredClone(entry.record);
          const sealed = entry.sealed === true;
          if (change(record, { lease: this.lease(id), sealed }) === false) return { ok: false, reason: "skipped", record: entry.record };
          this.releaseIfEnded(record);
          this.writeFile(pin, record, this.sealFor(seal, sealed, record, now));
          return { ok: true, record };
        });
      } catch (err) {
        if (isBusyError(err)) return { ok: false, reason: "busy" };
        throw err;
      }
    });
  }

  /**
   * Deletes an ended file `keepMs` after it ended, inside the lease file's transaction.
   * Its lease row stays, as every lease row does: the id is never handed out again.
   */
  sweep(id: string, now: number, keepMs: number): boolean {
    return this.refusedAs(false, () =>
      this.pinned(false, (pin) => {
        if (!this.connection(pin, false)) return false;
        try {
          return this.tx(() => {
            const entry = this.readOne(pin, id);
            const record = entry?.record;
            if (!pin || !record || isLive(record) || record.endedAt === null || now - record.endedAt < keepMs) return false;
            pin.unlink(triggerFileName(id));
            return true;
          });
        } catch (err) {
          if (isBusyError(err)) return false;
          throw err;
        }
      }),
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db?.close();
    this.db = null;
  }
}
