import type Database from "better-sqlite3";

import type { Migration } from "./migrations.js";
import { openSqliteFile } from "./sqliteFile.js";

// A work folder's lease file for its waits (src/triggers/store.ts): which process runs
// each one, and the counter their ids come from. It is opened with the board's own
// machinery (openSqliteFile: create-then-publish, header and application_id check,
// WAL, synchronous = FULL, append-only migrations) and claimed by the board lease
// file's rule (./leaseStore.ts): one permanent row per wait whose fence only rises, a
// claim that is one guarded UPDATE … RETURNING inside the caller's BEGIN IMMEDIATE
// transaction, live meaning `holder IS NOT NULL AND expires_at >= now`, and heartbeat
// and release guarded on id, holder and fence. No row is ever deleted, not even once
// its wait's file is gone: ids are never reused, so such a row is inert. A busy file is
// the caller's to treat as "not done, retry" (./busy.ts). All SQL for that file is
// here, as all board SQL is in this folder.

/** Append-only, as every board file's migrations are. */
const WAIT_LEASE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "ids and leases",
    sql: `
CREATE TABLE ids (k INTEGER PRIMARY KEY CHECK (k = 1), next INTEGER NOT NULL CHECK (next >= 1));
INSERT INTO ids (k, next) VALUES (1, 1);
CREATE TABLE leases (
  id          TEXT PRIMARY KEY,
  holder      TEXT,
  holder_kind TEXT,
  holder_pid  INTEGER,
  holder_host TEXT,
  fence       INTEGER NOT NULL DEFAULT 0,
  acquired_at INTEGER,
  expires_at  INTEGER
);
`,
  },
];

/** @internal The claim predicate, the board's CLAIM_GUARD on this file's columns. The race test's control replaces it with `1`. */
const WAIT_CLAIM_GUARD = "(holder IS NULL OR expires_at < @now)";

export interface WaitLease {
  id: string;
  holder: string | null;
  holderKind: "window" | "daemon" | null;
  holderPid: number | null;
  holderHost: string | null;
  fence: number;
  acquiredAt: number | null;
  expiresAt: number | null;
}

/** Who claims: a runner id and what to record of it. */
interface WaitHolder {
  id: string;
  kind: "window" | "daemon";
  pid: number;
  host: string;
}

interface WaitLeaseFileOptions {
  busyTimeoutMs: number;
  /** @internal The race test's control: a claim guard of `1`, and holds, heartbeats and releases not fenced. */
  claimGuard?: string;
  fenced?: boolean;
}

interface LeaseRow {
  id: string;
  holder: string | null;
  holder_kind: string | null;
  holder_pid: number | null;
  holder_host: string | null;
  fence: number;
  acquired_at: number | null;
  expires_at: number | null;
}

function toLease(row: LeaseRow): WaitLease {
  return {
    id: row.id,
    holder: row.holder,
    holderKind: row.holder_kind === "window" || row.holder_kind === "daemon" ? row.holder_kind : null,
    holderPid: row.holder_pid,
    holderHost: row.holder_host,
    fence: row.fence,
    acquiredAt: row.acquired_at,
    expiresAt: row.expires_at,
  };
}

/** One open lease file. Owns its connection and closes it. */
export class WaitLeaseFile {
  private readonly statements = new Map<string, Database.Statement>();
  private readonly claimGuard: string;
  private readonly fenced: boolean;

  private constructor(private readonly db: Database.Database, options: WaitLeaseFileOptions) {
    this.claimGuard = options.claimGuard ?? WAIT_CLAIM_GUARD;
    this.fenced = options.fenced ?? true;
  }

  /** Opens `file`, making it (published whole) when missing. */
  static open(file: string, options: WaitLeaseFileOptions): WaitLeaseFile {
    return new WaitLeaseFile(openSqliteFile(file, "waits", WAIT_LEASE_MIGRATIONS, { busyTimeoutMs: options.busyTimeoutMs }), options);
  }

  private stmt(sql: string): Database.Statement {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  /** Runs `fn` in one BEGIN IMMEDIATE transaction; a throw rolls it back and is rethrown. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  all(): WaitLease[] {
    return (this.stmt("SELECT * FROM leases ORDER BY id").all() as LeaseRow[]).map(toLease);
  }

  get(id: string): WaitLease | null {
    const row = this.stmt("SELECT * FROM leases WHERE id = ?").get(id) as LeaseRow | undefined;
    return row ? toLease(row) : null;
  }

  /** The permanent row, made when missing; its fence only rises from here. */
  ensureRow(id: string): void {
    this.stmt("INSERT INTO leases (id) VALUES (?) ON CONFLICT (id) DO NOTHING").run(id);
  }

  /** The guarded claim: the new fence, or null when someone holds a live lease. */
  claim(id: string, holder: WaitHolder, now: number, ttlMs: number): number | null {
    const row = this.stmt(
      `UPDATE leases SET holder = @holder, holder_kind = @kind, holder_pid = @pid, holder_host = @host,
              fence = fence + 1, acquired_at = @now, expires_at = @now + @ttlMs
        WHERE id = @id AND ${this.claimGuard}
       RETURNING fence`,
    ).get({ id, holder: holder.id, kind: holder.kind, pid: holder.pid, host: holder.host, now, ttlMs }) as { fence: number } | undefined;
    return row ? row.fence : null;
  }

  /** Whether `holder` with `fence` holds a live lease on `id` at `now`. */
  holds(id: string, holder: string, fence: number, now: number): boolean {
    if (!this.fenced) return true;
    const lease = this.get(id);
    return lease !== null && lease.holder === holder && lease.fence === fence && lease.expiresAt !== null && lease.expiresAt >= now;
  }

  /** Extends the lease while `holder` with `fence` still has it. */
  heartbeat(id: string, holder: string, fence: number, now: number, ttlMs: number): boolean {
    const guard = this.fenced ? "AND holder = @holder AND fence = @fence" : "";
    return this.stmt(`UPDATE leases SET expires_at = @now + @ttlMs WHERE id = @id ${guard}`).run({ id, holder, fence, now, ttlMs }).changes === 1;
  }

  /** Lets `holder`'s lease go: holder NULL, fence + 1. */
  release(id: string, holder: string, fence: number): boolean {
    return this.stmt("UPDATE leases SET holder = NULL, fence = fence + 1 WHERE id = @id AND holder = @holder AND fence = @fence").run({ id, holder, fence }).changes === 1;
  }

  /** Lets whoever holds `id` go (an end, or a control change that ends it): fence + 1, so their next fenced write fails. */
  releaseAny(id: string): void {
    this.stmt("UPDATE leases SET holder = NULL, fence = fence + 1 WHERE id = ? AND holder IS NOT NULL").run(id);
  }

  nextId(): number {
    return (this.stmt("SELECT next FROM ids WHERE k = 1").get() as { next: number }).next;
  }

  setNextId(next: number): void {
    this.stmt("UPDATE ids SET next = ? WHERE k = 1").run(next);
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }
}
