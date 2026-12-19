import fs from "node:fs";

import { BoardFileError } from "./errors.js";
import type { MigrationConnection } from "./migrations.js";
import type { SchemaFileReport } from "./types.js";

// What the two board files share, whatever binding opens them: their identity
// stamp, the publish step that moves a newly built file into place, and the
// schema report.

export type BoardFileKind = "content" | "leases" | "machine" | "waits";

/**
 * The `application_id` stamped into each file's header: "NXTC", "NXTL", "NXTM" (the
 * machine file) and "NXTW" (a work folder's lease file for its waits, src/triggers/store.ts).
 */
export const BOARD_APPLICATION_IDS: Readonly<Record<BoardFileKind, number>> = Object.freeze({
  content: 0x4e585443,
  leases: 0x4e58544c,
  machine: 0x4e58544d,
  waits: 0x4e585457,
});

/** Refuses a file stamped for something else, or written by a newer schema. */
export function checkBoardIdentity(
  file: string,
  kind: BoardFileKind,
  schemaLength: number,
  applicationId: number,
  userVersion: number,
): void {
  const expected = BOARD_APPLICATION_IDS[kind];
  if (applicationId !== expected) {
    const other = (Object.keys(BOARD_APPLICATION_IDS) as BoardFileKind[]).find((k) => BOARD_APPLICATION_IDS[k] === applicationId);
    throw new BoardFileError(
      file,
      "wrong-application",
      other
        ? `it is a board ${other} file, not the ${kind} file`
        : `application_id 0x${applicationId.toString(16).padStart(8, "0")}, expected 0x${expected.toString(16)}`,
    );
  }
  if (userVersion > schemaLength) {
    throw new BoardFileError(file, "newer-schema", `schema version ${userVersion}, this code knows up to ${schemaLength}`);
  }
}

/** `PRAGMA application_id` through either binding, as an unsigned number. */
export function readApplicationId(db: MigrationConnection): number {
  return (db.prepare("PRAGMA application_id").get() as { application_id: number }).application_id >>> 0;
}

// Moves the finished file into place without replacing one another process
// published meanwhile: link() fails with EEXIST where rename() would silently
// replace a board someone already opened. On a filesystem without hard links it
// falls back to rename.
export function publishFile(tmp: string, file: string): void {
  try {
    fs.linkSync(tmp, file);
    fs.unlinkSync(tmp);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      fs.unlinkSync(tmp);
      return;
    }
    if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS") {
      fs.renameSync(tmp, file);
      return;
    }
    throw err;
  }
}

export function fsyncPath(p: string, flags: "r" | "r+"): void {
  const fd = fs.openSync(p, flags);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function removeQuietly(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    // Already gone, or never made.
  }
}

/** Reads up to `bytes` from the start of `file` with node:fs; refuses a missing or empty file. */
export function readFileHead(file: string, bytes: number): Buffer {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new BoardFileError(file, "missing");
    throw err;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) throw new BoardFileError(file, "empty");
    const head = Buffer.alloc(Math.min(bytes, size));
    const read = fs.readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function describeBoardFile(db: MigrationConnection, kind: BoardFileKind, file: string): SchemaFileReport {
  const tables = (db.prepare("PRAGMA table_list").all() as { schema: string; name: string; type: string; strict: number }[])
    .filter((t) => t.schema === "main" && t.type === "table" && !t.name.startsWith("sqlite_"))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => ({
      name: t.name,
      strict: t.strict === 1,
      columns: (
        db.prepare(`PRAGMA table_info(${quoteIdent(t.name)})`).all() as { name: string; type: string; notnull: number; pk: number }[]
      ).map((c) => ({ name: c.name, type: c.type, notNull: c.notnull === 1, primaryKey: c.pk > 0 })),
    }));
  return {
    file: kind,
    path: file,
    journalMode: String((db.prepare("PRAGMA journal_mode").get() as { journal_mode: unknown }).journal_mode),
    applicationId: readApplicationId(db),
    userVersion: (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    tables,
  };
}
