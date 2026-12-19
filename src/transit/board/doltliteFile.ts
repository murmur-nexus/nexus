import { randomBytes } from "node:crypto";
import path from "node:path";
import fs from "node:fs";

import {
  BOARD_APPLICATION_IDS,
  checkBoardIdentity,
  fsyncPath,
  publishFile,
  readApplicationId,
  readFileHead,
  removeQuietly,
} from "./boardFile.js";
import { doltliteEngine, openDoltlite, type DoltliteDatabase } from "./doltlite.js";
import { BoardFileError } from "./errors.js";
import { commitAuthor } from "./history.js";
import { applyAllMigrations, runPendingMigrations, userVersion, type Migration } from "./migrations.js";

// Creating and opening the content file, a doltlite database (D8, ADR 0017 e).
//
// As with the lease file, a missing file is built under a temporary name and
// linked into place only once complete, and an existing file's first bytes are
// read with node:fs before the binding is let near it: doltlite turns a missing
// or empty path into a new doltlite file, so a refused file is never opened by
// the binding and never written. The schema and the board row land in the
// file's first commit; each later migration is a commit of its own.

/**
 * The first 4 bytes of every doltlite file: `CHUNK_STORE_MAGIC` 0x444C5443
 * written little-endian at offset 0 of the manifest (doltlite tag 0.51.4,
 * src/chunk_store.h:15, src/chunk_store.c:229).
 */
const DOLTLITE_MAGIC = Buffer.from("CTLD", "latin1");

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");

/** The actor every create and migrate commit names. */
const FILE_ACTOR = "nexus transit";

const COMMIT_SQL = "SELECT dolt_commit('-A', '-m', ?, '--author', ?) AS hash";

/** Records one doltlite commit of everything changed; the caller's transaction must make it its last statement. */
export function commitAll(db: DoltliteDatabase, message: string, actor: string): string {
  return String((db.prepare(COMMIT_SQL).get(message, commitAuthor(actor)) as { hash: unknown }).hash);
}

interface OpenDoltliteFileOptions {
  busyTimeoutMs: number;
  /** Runs inside the creation transaction of a brand-new file, after its migrations; returns the board id the first commit names. */
  initialize?: (db: DoltliteDatabase) => string;
}

/** The sidecar lock file doltlite keeps beside `file`. */
export function doltliteLockFile(file: string): string {
  return path.join(path.dirname(file), `.${path.basename(file)}-lock`);
}

export function openDoltliteFile(file: string, migrations: readonly Migration[], options: OpenDoltliteFileOptions): DoltliteDatabase {
  if (!fs.existsSync(file)) createDoltliteFile(file, migrations, options);
  return openExistingDoltliteFile(file, migrations, options);
}

function createDoltliteFile(file: string, migrations: readonly Migration[], options: OpenDoltliteFileOptions): void {
  const tmp = `${file}.creating-${process.pid}-${randomBytes(6).toString("hex")}`;
  let db: DoltliteDatabase | undefined;
  try {
    db = openDoltlite(tmp, { busyTimeoutMs: options.busyTimeoutMs });
    db.exec(`PRAGMA application_id = ${BOARD_APPLICATION_IDS.content}`);
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      applyAllMigrations(db, migrations);
      const boardId = options.initialize?.(db) ?? "(none)";
      commitAll(db, `create (${FILE_ACTOR}): board ${boardId}, content schema v${migrations.length}`, FILE_ACTOR);
      committed = true;
      db.exec("COMMIT");
    } catch (err) {
      if (db.inTransaction) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // After the commit point there is nothing left to undo.
        }
      }
      if (!committed) throw err;
    }
    db.close();
    db = undefined;
    fsyncPath(tmp, "r+");
    publishFile(tmp, file);
    fsyncPath(path.dirname(file), "r");
  } catch (err) {
    if (db?.isOpen) db.close();
    removeQuietly(tmp);
    throw err;
  } finally {
    removeQuietly(doltliteLockFile(tmp));
  }
}

/**
 * Checks the content file's first bytes with node:fs alone: refuses an empty
 * file, a stock SQLite file and anything not starting `CTLD`. Never opens or
 * writes the file.
 */
function checkDoltliteHeader(file: string): void {
  const head = readFileHead(file, SQLITE_MAGIC.length);
  if (head.length === SQLITE_MAGIC.length && head.equals(SQLITE_MAGIC)) {
    throw new BoardFileError(file, "not-doltlite", "it is a stock SQLite file");
  }
  if (head.length < DOLTLITE_MAGIC.length || !head.subarray(0, DOLTLITE_MAGIC.length).equals(DOLTLITE_MAGIC)) {
    throw new BoardFileError(file, "not-doltlite");
  }
}

function openExistingDoltliteFile(file: string, migrations: readonly Migration[], options: OpenDoltliteFileOptions): DoltliteDatabase {
  checkDoltliteHeader(file);
  const db = openDoltlite(file, { busyTimeoutMs: options.busyTimeoutMs });
  try {
    const engine = doltliteEngine(db);
    if (engine !== "prolly") throw new BoardFileError(file, "not-doltlite", `doltlite_engine() is ${engine}, expected prolly`);
    checkBoardIdentity(file, "content", migrations.length, readApplicationId(db), userVersion(db));
    db.exec("PRAGMA foreign_keys = ON");
    runPendingMigrations(db, migrations, (m) => {
      commitAll(db, `migrate (${FILE_ACTOR}): content schema v${m.version} (${m.name})`, FILE_ACTOR);
    });
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}
