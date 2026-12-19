import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import {
  BOARD_APPLICATION_IDS,
  checkBoardIdentity,
  describeBoardFile,
  fsyncPath,
  publishFile,
  readApplicationId,
  removeQuietly,
  type BoardFileKind,
} from "./boardFile.js";
import { BoardFileError } from "./errors.js";
import { applyAllMigrations, runPendingMigrations, userVersion, type Migration } from "./migrations.js";
import type { SchemaFileReport } from "./types.js";

// Creating and opening a stock SQLite board file (D8): the lease file. The
// content file is doltlite (./doltliteFile.ts).
//
// A missing file is built under a temporary name and moved into place only once
// it is complete, so a crash leaves at most a `.creating-*` file, never a
// half-made board file. An existing file's 100-byte SQLite header is read with
// node:fs and checked before the binding is let near it: SQLite opens a 0-byte
// file as an empty database without complaint and fails a non-SQLite file only
// on first access, and either would let the binding write to a file that is not
// ours. A refused file is never opened by the binding and never written.

export { BOARD_APPLICATION_IDS, type BoardFileKind };

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");
const HEADER_BYTES = 100;
const USER_VERSION_OFFSET = 60;
const APPLICATION_ID_OFFSET = 68;

interface OpenSqliteFileOptions {
  busyTimeoutMs: number;
  /** Runs inside the creation transaction of a brand-new file, after its migrations. */
  initialize?: (db: Database.Database) => void;
}

export function openSqliteFile(
  file: string,
  kind: BoardFileKind,
  migrations: readonly Migration[],
  options: OpenSqliteFileOptions,
): Database.Database {
  if (!fs.existsSync(file)) createSqliteFile(file, kind, migrations, options);
  return openExistingSqliteFile(file, kind, migrations, options);
}

function createSqliteFile(
  file: string,
  kind: BoardFileKind,
  migrations: readonly Migration[],
  options: OpenSqliteFileOptions,
): void {
  const tmp = `${file}.creating-${process.pid}-${randomBytes(6).toString("hex")}`;
  let db: Database.Database | undefined;
  try {
    db = new Database(tmp, { timeout: options.busyTimeoutMs });
    db.pragma(`application_id = ${BOARD_APPLICATION_IDS[kind]}`);
    const mode = db.pragma("journal_mode = WAL", { simple: true });
    if (mode !== "wal") throw new BoardFileError(tmp, "not-wal", `journal_mode is ${String(mode)}`);
    db.pragma("synchronous = FULL");
    if (kind === "content") db.pragma("foreign_keys = ON");
    db.exec("BEGIN IMMEDIATE");
    try {
      applyAllMigrations(db, migrations);
      options.initialize?.(db);
      db.exec("COMMIT");
    } catch (err) {
      if (db.inTransaction) db.exec("ROLLBACK");
      throw err;
    }
    // Closing the last connection checkpoints the WAL into the main file and
    // removes it; a WAL left behind would be lost when the main file moves.
    db.close();
    db = undefined;
    if (fs.existsSync(`${tmp}-wal`)) throw new Error(`${tmp}-wal was left behind after close; not moving ${tmp} into place`);
    fsyncPath(tmp, "r+");
    publishFile(tmp, file);
    fsyncPath(path.dirname(file), "r");
  } catch (err) {
    if (db?.open) db.close();
    removeQuietly(tmp);
    throw err;
  } finally {
    removeQuietly(`${tmp}-wal`);
    removeQuietly(`${tmp}-shm`);
  }
}

/** Checks a file's header with node:fs alone. Throws BoardFileError; never opens or writes the file. */
export function checkSqliteHeader(file: string, kind: BoardFileKind, migrations: readonly Migration[]): void {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new BoardFileError(file, "missing");
    throw err;
  }
  const header = Buffer.alloc(HEADER_BYTES);
  let read: number;
  let size: number;
  try {
    size = fs.fstatSync(fd).size;
    read = size === 0 ? 0 : fs.readSync(fd, header, 0, HEADER_BYTES, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (size === 0) throw new BoardFileError(file, "empty");
  if (read < HEADER_BYTES || !header.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) {
    throw new BoardFileError(file, "not-sqlite");
  }
  checkBoardIdentity(file, kind, migrations.length, header.readUInt32BE(APPLICATION_ID_OFFSET), header.readUInt32BE(USER_VERSION_OFFSET));
}

function openExistingSqliteFile(
  file: string,
  kind: BoardFileKind,
  migrations: readonly Migration[],
  options: OpenSqliteFileOptions,
): Database.Database {
  checkSqliteHeader(file, kind, migrations);
  const db = new Database(file, { fileMustExist: true, timeout: options.busyTimeoutMs });
  try {
    // The header on disk can trail a WAL that is not yet checkpointed, so the
    // identity is checked again through the binding before anything is written.
    checkBoardIdentity(file, kind, migrations.length, readApplicationId(db), userVersion(db));
    const mode = db.pragma("journal_mode = WAL", { simple: true });
    if (mode !== "wal") throw new BoardFileError(file, "not-wal", `journal_mode is ${String(mode)}`);
    // A lease write lost to power failure rewinds a fence, which fails open;
    // content takes the same setting for simplicity.
    db.pragma("synchronous = FULL");
    if (kind === "content") db.pragma("foreign_keys = ON");
    runPendingMigrations(db, migrations);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

export function describeSqliteFile(db: Database.Database, kind: BoardFileKind, file: string): SchemaFileReport {
  return describeBoardFile(db, kind, file);
}
