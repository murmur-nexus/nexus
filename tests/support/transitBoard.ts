// Test-only helpers for the Transit board. They reach the files with the
// bindings directly (better-sqlite3 for the lease file, doltlite for the content
// file), which src/ outside the board module may not do; tests may, to plant
// rows and hold locks the service has no API for.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

import Database from "better-sqlite3";

import { MACHINE_FILE_ENV, type Lease } from "../../src/transit/board/index.js";

// A driver run in a test counts its capsules in the machine file; keep that out
// of the user's ~/.nexus/transit/machine.sqlite even when a test file is run on
// its own, without scripts/run-tests.mjs, which sets the same variable.
if (!process.env[MACHINE_FILE_ENV]) {
  process.env[MACHINE_FILE_ENV] = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-machine-file-test-")), "machine.sqlite");
}

export function makeProject(name: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `nexus-${name}-test-`)));
}

/**
 * Inserts or replaces one `leases` row. Absent fields are NULL, `fence` 0;
 * `capsules` is written only when given, so the column's default applies and a
 * pre-capsules file can be planted.
 */
export function plantLease(leaseFile: string, row: Partial<Lease> & { cardId: string; track: string }): void {
  const db = new Database(leaseFile, { fileMustExist: true, timeout: 5000 });
  // Optional columns are written only when given, so a lease file at an older migration still takes the row.
  const optional: [column: string, param: string, value: unknown][] = [];
  if (row.capsules !== undefined) optional.push(["capsules", "capsules", row.capsules]);
  if (row.scriptId !== undefined) optional.push(["script_id", "scriptId", row.scriptId]);
  if (row.seized !== undefined) optional.push(["seized", "seized", row.seized ? 1 : 0]);
  try {
    db.prepare(
      `INSERT OR REPLACE INTO leases (card_id, track, daemon_id, fence, acquired_at, expires_at, session_id, formation_id${optional.map(([c]) => `, ${c}`).join("")})
       VALUES (@cardId, @track, @daemonId, @fence, @acquiredAt, @expiresAt, @sessionId, @formationId${optional.map(([, p]) => `, @${p}`).join("")})`,
    ).run({
      ...Object.fromEntries(optional.map(([, p, v]) => [p, v])),
      cardId: row.cardId,
      track: row.track,
      daemonId: row.daemonId ?? null,
      fence: row.fence ?? 0,
      acquiredAt: row.acquiredAt ?? null,
      expiresAt: row.expiresAt ?? null,
      sessionId: row.sessionId ?? null,
      formationId: row.formationId ?? null,
    });
  } finally {
    db.close();
  }
}

/** A raw connection on a board file, whichever binding the file needs. */
export interface RawConnection {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown; get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[] };
  close(): void;
}

interface DoltliteModule {
  DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => RawConnection;
  binPath(): string;
}

/** The doltlite binding, for tests. */
export function doltliteModule(): DoltliteModule {
  return createRequire(import.meta.url)("@dolthub/doltlite") as DoltliteModule;
}

/** True when `file` starts with doltlite's magic, "CTLD". */
export function isDoltliteFile(file: string): boolean {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(4);
    return fs.readSync(fd, head, 0, 4, 0) === 4 && head.toString("latin1") === "CTLD";
  } finally {
    fs.closeSync(fd);
  }
}

/** Opens `file` with doltlite when it is a doltlite file, else with better-sqlite3. The file must exist. */
export function openRaw(file: string, opts: { readOnly?: boolean; busyTimeoutMs?: number } = {}): RawConnection {
  if (!fs.existsSync(file)) throw new Error(`${file} does not exist`);
  if (isDoltliteFile(file)) {
    const db = new (doltliteModule().DatabaseSync)(file, opts.readOnly ? { readOnly: true } : {});
    db.exec(`PRAGMA busy_timeout = ${opts.busyTimeoutMs ?? 5000}`);
    return db;
  }
  return new Database(file, { fileMustExist: true, readonly: opts.readOnly === true, timeout: opts.busyTimeoutMs ?? 5000 });
}

/** Opens a raw connection and takes the file's write lock until `release()`; either binding. */
export function holdWriteLock(file: string): { release(): void } {
  const db = openRaw(file);
  db.exec("BEGIN IMMEDIATE");
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      db.exec("ROLLBACK");
      db.close();
    },
  };
}

export interface FakeClock {
  (): number;
  set(value: number): void;
  advance(ms: number): void;
  /** How many times the clock has been read. */
  readonly reads: number;
}

/** A controllable clock; it moves only when told to. */
export function fakeClock(start: number): FakeClock {
  let value = start;
  let reads = 0;
  const clock = (() => {
    reads++;
    return value;
  }) as FakeClock;
  clock.set = (v) => {
    value = v;
  };
  clock.advance = (ms) => {
    value += ms;
  };
  Object.defineProperty(clock, "reads", { get: () => reads });
  return clock;
}

export function fileFingerprint(file: string): { sha256: string; size: number } {
  const bytes = fs.readFileSync(file);
  return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
}

/** Takes the content file's write lock through the doltlite binding until `release()`. */
export function holdContentWriteLock(contentFile: string): { release(): void } {
  if (!isDoltliteFile(contentFile)) throw new Error(`${contentFile} is not a doltlite file`);
  return holdWriteLock(contentFile);
}

/** The commits of a content file, newest first. */
export function doltLog(contentFile: string): { hash: string; committer: string; email: string; message: string }[] {
  const db = openRaw(contentFile, { readOnly: true });
  try {
    return (db.prepare("SELECT commit_hash, committer, email, message FROM dolt_log").all() as {
      commit_hash: string;
      committer: string;
      email: string;
      message: string;
    }[]).map((r) => ({ hash: r.commit_hash, committer: r.committer, email: r.email, message: r.message }));
  } finally {
    db.close();
  }
}

/** Runs one counting query on a raw connection to the content file. */
export function rawCount(file: string, sql: string): number {
  const db = openRaw(file, { readOnly: true });
  try {
    return Number(Object.values(db.prepare(sql).get() as Record<string, unknown>)[0]);
  } finally {
    db.close();
  }
}

/** Runs `sql` on a raw connection and closes it (a stock SQLite file's WAL is checkpointed into the main file). */
export function rawExec(file: string, sql: string): void {
  const db = openRaw(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}
