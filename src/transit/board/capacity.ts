import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";

import { resolveBusyPolicy, withBusyRetry, type BusyPolicy } from "./busy.js";
import { assertCount, assertDaemonId } from "./leaseInput.js";
import { CAPSULES_IN_USE_SQL, RUNNING_DEMAND_SQL, claimOutcomeForError, type RunningDemandRow } from "./leaseStore.js";
import { LEASE_MIGRATIONS, MACHINE_MIGRATIONS, userVersion } from "./migrations.js";
import { DEFAULT_HOST_LIMITS, cpuFit, memoryAdmission, type RunningDemand } from "../resources/fit.js";
import type { HostProbe } from "../resources/host.js";
import { readClock } from "./doltliteContentStore.js";
import { checkSqliteHeader, openSqliteFile } from "./sqliteFile.js";
import type { BoardService } from "./service.js";
import type { ClaimRequest, ClaimResult } from "./types.js";

// The machine capsule ceiling (`--max-capsules`, ADR 0016), counted across every
// Transit driver this user runs on this machine. The machine file is a registry
// of (board lease file, daemon id) pairs and a lock; it holds no lease. The count
// is the capsules of each registered daemon's live leases in each registered
// lease file, read under the machine file's write lock, so release, heartbeat,
// expiry, seize and reconcile change it with nothing here to keep in step.
//
// Lock order is always the machine file, then the lease file: `admit` takes the
// machine write lock, counts, and runs the board's claim (its own BEGIN IMMEDIATE
// on the lease file) before letting go. Nothing takes a lease lock and then the
// machine lock.
//
// The same lock holds the host rules (ADR 0018): with a host probe, `admit`
// reads the host and every registered lease file's running demand, and refuses
// `memory` or `cpu` before the claim, so two drivers cannot both take the last
// room on the machine.

/** The lease migration that added the run demand columns; a lease file below it holds no demand. */
const DEMAND_LEASE_VERSION = 5;

/** Overrides the machine file's default path. */
export const MACHINE_FILE_ENV = "NEXUS_TRANSIT_MACHINE_FILE";

/** The machine file: `$NEXUS_TRANSIT_MACHINE_FILE`, else `<home>/.nexus/transit/machine.sqlite`. */
export function machineFilePath(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const override = env[MACHINE_FILE_ENV];
  if (override !== undefined && override !== "") return path.resolve(override);
  return path.join(home, ".nexus", "transit", "machine.sqlite");
}

/** The shared count, as one budget reads it. */
export interface MachineUsage {
  /** Capsules reserved by the live leases of every registered driver. */
  inUse: number;
  /** Registered boards whose count is above 0. */
  boards: number;
  /** This budget's own ceiling; null when it has none. */
  max: number | null;
}

export interface OpenMachineBudgetOptions {
  /** The machine file; see `machineFilePath`. Created, with its directory, when missing. */
  file: string;
  daemonId: string;
  /** This driver's `--max-capsules`; null counts and registers but never refuses. */
  maxConcurrentCapsules: number | null;
  /** Epoch ms for lease liveness. Default `Date.now`. */
  clock?: () => number;
  busy?: Partial<BusyPolicy>;
  onBusyRetry?: (attempt: number, err: unknown) => void;
  /** Reads the host for the claim-time memory and CPU rules; null (the default) leaves them off. */
  host?: HostProbe | null;
}

/** Opens (creating when missing) the machine file and returns this driver's budget over it. */
export function openMachineBudget(opts: OpenMachineBudgetOptions): Promise<MachineCapsuleBudget> {
  return openMachineBudgetInternal(opts);
}

/**
 * @internal `openMachineBudget` with a test seam: `lock: false` counts and claims
 * without the machine file's write lock, which is how the machine race test's
 * control lets two drivers both take the last slot.
 */
export async function openMachineBudgetInternal(
  opts: OpenMachineBudgetOptions,
  internals: { lock?: boolean } = {},
): Promise<MachineCapsuleBudget> {
  if (typeof opts?.file !== "string" || opts.file === "") throw new TypeError("openMachineBudget needs a file");
  assertDaemonId(opts.daemonId);
  if (opts.maxConcurrentCapsules !== null) assertCount(opts.maxConcurrentCapsules, "maxConcurrentCapsules");
  const busy = resolveBusyPolicy(opts.busy);
  const file = path.resolve(opts.file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = await withBusyRetry(
    () => openSqliteFile(file, "machine", MACHINE_MIGRATIONS, { busyTimeoutMs: busy.busyTimeoutMs }),
    busy,
    opts.onBusyRetry,
  );
  return new MachineCapsuleBudget(CONSTRUCT, {
    db,
    file,
    daemonId: opts.daemonId,
    maxConcurrentCapsules: opts.maxConcurrentCapsules,
    clock: opts.clock ?? Date.now,
    busy,
    onBusyRetry: opts.onBusyRetry,
    lock: internals.lock ?? true,
    host: opts.host ?? null,
  });
}

const CONSTRUCT = Symbol("MachineCapsuleBudget");

interface BudgetParts {
  db: Database.Database;
  file: string;
  daemonId: string;
  maxConcurrentCapsules: number | null;
  clock: () => number;
  busy: BusyPolicy;
  onBusyRetry?: (attempt: number, err: unknown) => void;
  lock: boolean;
  host: HostProbe | null;
}

// The path a board is registered under: its lease file with symlinks resolved,
// so one board reached through two paths is one registry row.
function registeredPath(board: BoardService): string {
  return fs.realpathSync(board.paths.leaseFile);
}

/** A connection to one registered lease file, kept while the file is the same inode. */
interface LeaseReader {
  db: Database.Database;
  dev: number;
  ino: number;
  count: Database.Statement;
  /** RUNNING_DEMAND_SQL, once the file has the demand columns. */
  demand: Database.Statement | null;
}

/** RUNNING_DEMAND_SQL on `db`, or null when its schema predates the demand columns. */
function demandStatement(db: Database.Database): Database.Statement | null {
  return userVersion(db) >= DEMAND_LEASE_VERSION ? db.prepare(RUNNING_DEMAND_SQL) : null;
}

function toRunningDemand(row: RunningDemandRow, leaseFile: string): RunningDemand {
  return {
    cardId: row.card_id,
    track: row.track,
    leaseFile,
    memoryExpectedBytes: row.memory_expected_bytes,
    memoryCurrentBytes: row.memory_current_bytes,
    coresExpected: (row.cores_expected_milli ?? 0) / 1000,
    acquiredAt: row.acquired_at,
  };
}

const REGISTER_SQL = "INSERT OR IGNORE INTO boards (lease_file, daemon_id, registered_at) VALUES (?, ?, ?)";

/**
 * One driver's view of the machine count, and its own ceiling against it.
 * Instances come from `openMachineBudget`.
 */
export class MachineCapsuleBudget {
  readonly file: string;
  readonly daemonId: string;
  readonly maxConcurrentCapsules: number | null;
  /** The host the claim-time memory and CPU rules read; null when they are off. */
  readonly host: HostProbe | null;
  private readonly db: Database.Database;
  private readonly clock: () => number;
  private readonly busy: BusyPolicy;
  private readonly onBusyRetry?: (attempt: number, err: unknown) => void;
  private readonly lock: boolean;
  private readonly registered = new Set<string>();
  private readonly readers = new Map<string, LeaseReader>();
  private tail: Promise<unknown> = Promise.resolve();
  private isClosed = false;

  /** @internal Use `openMachineBudget`. */
  constructor(token: typeof CONSTRUCT, parts: BudgetParts) {
    if (token !== CONSTRUCT) throw new TypeError("use openMachineBudget() to open a machine budget");
    this.db = parts.db;
    this.file = parts.file;
    this.daemonId = parts.daemonId;
    this.maxConcurrentCapsules = parts.maxConcurrentCapsules;
    this.clock = parts.clock;
    this.busy = parts.busy;
    this.onBusyRetry = parts.onBusyRetry;
    this.lock = parts.lock;
    this.host = parts.host;
  }

  private assertOpen(): void {
    if (this.isClosed) throw new TypeError("this machine budget is closed");
  }

  /** Registers `board`'s lease file under this budget's daemon id, so its leases count from now on. Idempotent. */
  async attach(board: BoardService): Promise<void> {
    this.assertOpen();
    const leaseFile = registeredPath(board);
    if (this.registered.has(leaseFile)) return;
    await withBusyRetry(
      () => this.db.prepare(REGISTER_SQL).run(leaseFile, this.daemonId, readClock(this.clock)),
      this.busy,
      this.onBusyRetry,
    );
    this.registered.add(leaseFile);
  }

  /**
   * The shared count now. Rejects when a registered lease file that still
   * exists cannot be read; a gone one is dropped from the registry and counts 0.
   */
  async usage(): Promise<MachineUsage> {
    this.assertOpen();
    return withBusyRetry(() => this.locked(() => this.count(readClock(this.clock))), this.busy, this.onBusyRetry);
  }

  /**
   * Every live lease of every registered (lease file, daemon) pair whose run
   * carries an expected demand, read under the machine lock as `usage` is.
   */
  async running(): Promise<RunningDemand[]> {
    this.assertOpen();
    return withBusyRetry(() => this.locked(() => this.runningNow(readClock(this.clock))), this.busy, this.onBusyRetry);
  }

  /** `usage().inUse`. */
  async inUse(): Promise<number> {
    return (await this.usage()).inUse;
  }

  /**
   * @internal Called by `BoardService.claim`. Under the machine file's write
   * lock: registers `board`, refuses with `machine-capacity` when this budget
   * has a ceiling and the request does not fit the shared count, or runs
   * `claim`. A busy machine file resolves `busy`, retry; it never rejects.
   */
  admit(board: BoardService, req: ClaimRequest, claim: () => ClaimResult): Promise<ClaimResult> {
    if (req.daemonId !== this.daemonId) {
      return Promise.reject(
        new TypeError(`claim for daemon ${req.daemonId} went through the machine budget of daemon ${this.daemonId}`),
      );
    }
    // SQLite's lock does not serialise two claims on one connection; this does.
    return this.serial(async (): Promise<ClaimResult> => {
      this.assertOpen();
      const now = readClock(this.clock);
      let begun = false;
      if (this.lock) {
        try {
          this.db.exec("BEGIN IMMEDIATE");
          begun = true;
        } catch (err) {
          return claimOutcomeForError(err);
        }
      }
      let result: ClaimResult;
      try {
        const leaseFile = registeredPath(board);
        this.db.prepare(REGISTER_SQL).run(leaseFile, this.daemonId, now);
        this.registered.add(leaseFile);
        const max = this.maxConcurrentCapsules;
        const refusal =
          max !== null && this.count(now).inUse + req.capsules > max ? ("machine-capacity" as const) : this.hostRefusal(req, now);
        result = refusal !== null ? { claimed: false, reason: refusal, retry: false } : claim();
      } catch (err) {
        if (begun && this.db.inTransaction) this.db.exec("ROLLBACK");
        return claimOutcomeForError(err);
      }
      // The lease is the record; a claim already made stands even if this commit fails.
      if (begun) {
        try {
          this.db.exec("COMMIT");
        } catch {
          if (this.db.inTransaction) this.db.exec("ROLLBACK");
        }
      }
      return result;
    });
  }

  /** Closes the machine file and every lease file it read. Idempotent; queued claims finish first. */
  async close(): Promise<void> {
    if (this.isClosed) return;
    await this.tail;
    if (this.isClosed) return;
    this.isClosed = true;
    for (const reader of this.readers.values()) reader.db.close();
    this.readers.clear();
    this.db.close();
  }

  /** True once `close` has run. */
  get closed(): boolean {
    return this.isClosed;
  }

  // Runs `fn` in a write transaction on the machine file, when this budget locks.
  private locked<T>(fn: () => T): T {
    if (!this.lock) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      if (this.db.inTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // Inside the machine transaction: the host rules for `req`, when this budget reads the host and the run has a demand.
  // The lock makes the idle-host admission one at a time machine-wide: a second driver sees the first's lease running.
  private hostRefusal(req: ClaimRequest, now: number): "memory" | "cpu" | null {
    if (this.host === null || req.demand == null || req.capsules === 0) return null;
    const limits = req.hostLimits ?? DEFAULT_HOST_LIMITS;
    const facts = this.host.read();
    const running = this.runningNow(now);
    const memory = memoryAdmission({
      memAvailableBytes: facts.memAvailableBytes,
      reserveBytes: limits.memoryReserveBytes,
      running,
      needBytes: req.demand.memoryBytes,
      measured: req.demand.measured,
    });
    if (!memory.admitted) return "memory";
    if (!cpuFit(facts.vcpus, limits.cpuFactor, running, req.demand.cores).fits) return "cpu";
    return null;
  }

  // Inside the machine transaction: every registered daemon's live leases with a demand, each
  // (lease file, daemon) pair once, as `count` reads them.
  private runningNow(now: number): RunningDemand[] {
    const rows = this.db.prepare("SELECT lease_file, daemon_id FROM boards ORDER BY lease_file, daemon_id").all() as {
      lease_file: string;
      daemon_id: string;
    }[];
    const counted = new Set<string>();
    const out: RunningDemand[] = [];
    for (const row of rows) {
      const reader = this.reader(row.lease_file);
      if (reader === null) {
        this.db.prepare("DELETE FROM boards WHERE lease_file = ?").run(row.lease_file);
        continue;
      }
      const pairKey = `${reader.dev}:${reader.ino}:${row.daemon_id}`;
      if (counted.has(pairKey)) continue;
      counted.add(pairKey);
      reader.demand ??= demandStatement(reader.db);
      if (reader.demand === null) continue;
      for (const r of reader.demand.all({ now, daemonId: row.daemon_id }) as RunningDemandRow[]) out.push(toRunningDemand(r, row.lease_file));
    }
    return out;
  }

  // Inside the machine transaction: sums each registered daemon's live capsules
  // in each registered lease file, and drops the rows of a lease file that is gone.
  // Files are told apart by (dev, ino), so a lease file registered under two
  // paths that realpath does not unify (a bind mount, a hard-linked directory)
  // still counts once per daemon.
  private count(now: number): MachineUsage {
    const rows = this.db.prepare("SELECT lease_file, daemon_id FROM boards ORDER BY lease_file, daemon_id").all() as {
      lease_file: string;
      daemon_id: string;
    }[];
    const perFile = new Map<string, number>();
    const counted = new Set<string>();
    for (const row of rows) {
      const reader = this.reader(row.lease_file);
      if (reader === null) {
        this.db.prepare("DELETE FROM boards WHERE lease_file = ?").run(row.lease_file);
        continue;
      }
      const fileKey = `${reader.dev}:${reader.ino}`;
      const pairKey = `${fileKey}:${row.daemon_id}`;
      if (counted.has(pairKey)) continue;
      counted.add(pairKey);
      const { total } = reader.count.get({ now, daemonId: row.daemon_id }) as { total: number };
      perFile.set(fileKey, (perFile.get(fileKey) ?? 0) + total);
    }
    let inUse = 0;
    let boards = 0;
    for (const total of perFile.values()) {
      inUse += total;
      if (total > 0) boards++;
    }
    return { inUse, boards, max: this.maxConcurrentCapsules };
  }

  // A reader for `leaseFile`, or null when the file is gone. Any other failure throws.
  private reader(leaseFile: string): LeaseReader | null {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(leaseFile);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        this.dropReader(leaseFile);
        return null;
      }
      throw err;
    }
    const cached = this.readers.get(leaseFile);
    if (cached && cached.dev === stat.dev && cached.ino === stat.ino) return cached;
    this.dropReader(leaseFile);
    checkSqliteHeader(leaseFile, "leases", LEASE_MIGRATIONS);
    const db = new Database(leaseFile, { fileMustExist: true, timeout: this.busy.busyTimeoutMs });
    try {
      const reader: LeaseReader = { db, dev: stat.dev, ino: stat.ino, count: db.prepare(CAPSULES_IN_USE_SQL), demand: demandStatement(db) };
      this.readers.set(leaseFile, reader);
      return reader;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  private dropReader(leaseFile: string): void {
    this.readers.get(leaseFile)?.db.close();
    this.readers.delete(leaseFile);
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

/**
 * Every running demand the machine file knows of, read without creating,
 * registering or locking anything: for `nexus transit capacity` and `status`.
 * Null when the machine file does not exist. A registered lease file that is
 * gone, unreadable or older than the demand columns contributes nothing.
 */
export function readMachineRunning(opts: { file: string; now?: number }): RunningDemand[] | null {
  const file = path.resolve(opts.file);
  if (!fs.existsSync(file)) return null;
  checkSqliteHeader(file, "machine", MACHINE_MIGRATIONS);
  const now = opts.now ?? Date.now();
  const machine = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const rows = machine.prepare("SELECT lease_file, daemon_id FROM boards ORDER BY lease_file, daemon_id").all() as {
      lease_file: string;
      daemon_id: string;
    }[];
    const byFile = new Map<string, string[]>();
    for (const row of rows) byFile.set(row.lease_file, [...(byFile.get(row.lease_file) ?? []), row.daemon_id]);
    const seen = new Set<string>();
    const out: RunningDemand[] = [];
    for (const [leaseFile, daemons] of byFile) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(leaseFile);
        checkSqliteHeader(leaseFile, "leases", LEASE_MIGRATIONS);
      } catch {
        continue;
      }
      const fileKey = `${stat.dev}:${stat.ino}`;
      let db: Database.Database | null = null;
      try {
        db = new Database(leaseFile, { readonly: true, fileMustExist: true });
        const demand = demandStatement(db);
        if (demand === null) continue;
        for (const daemonId of daemons) {
          if (seen.has(`${fileKey}:${daemonId}`)) continue;
          seen.add(`${fileKey}:${daemonId}`);
          for (const r of demand.all({ now, daemonId }) as RunningDemandRow[]) out.push(toRunningDemand(r, leaseFile));
        }
      } catch {
        continue;
      } finally {
        db?.close();
      }
    }
    return out;
  } finally {
    machine.close();
  }
}
