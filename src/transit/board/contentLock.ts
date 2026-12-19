import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { isDoltliteBusy, openDoltlite, type DoltliteDatabase } from "./doltlite.js";
import type { BoardPaths } from "./types.js";

// What `nexus transit board backup` needs of the content file beyond the board service:
// its write lock, held on a connection of the backup's own while the copy is taken and
// until the copy is marked moved out, the copy itself, and a copy's head read without
// opening the board. doltlite holds no file lock between transactions, so this lock is
// what keeps one-off commands from writing mid-copy (docs/transit/doltlite-contract.md,
// "Board copy"). The lock's connection only takes the lock; it never reads or writes a row.

export interface ContentWriteLock {
  /** Lets the write lock go and closes the connection. Idempotent. */
  release(): void;
}

/** How long one BEGIN IMMEDIATE waits on another writer before it is tried again. */
const LOCK_BUSY_TIMEOUT_MS = 2_000;
/** How long the lock is tried for in all before the backup gives up. */
export const CONTENT_LOCK_DEADLINE_MS = 120_000;

/**
 * Takes the content file's write lock (`BEGIN IMMEDIATE`) on a new connection. Waits out
 * other writers until `deadlineMs`; rejects when the file is not there, the deadline passes
 * or `signal` aborts.
 */
export async function takeContentWriteLock(
  paths: Pick<BoardPaths, "contentFile">,
  opts: { deadlineMs?: number; signal?: AbortSignal } = {},
): Promise<ContentWriteLock> {
  if (!fs.existsSync(paths.contentFile)) throw new Error(`${paths.contentFile} does not exist`);
  const db: DoltliteDatabase = openDoltlite(paths.contentFile, { busyTimeoutMs: LOCK_BUSY_TIMEOUT_MS });
  const deadline = Date.now() + (opts.deadlineMs ?? CONTENT_LOCK_DEADLINE_MS);
  try {
    for (;;) {
      opts.signal?.throwIfAborted();
      try {
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (err) {
        if (!isDoltliteBusy(err) || Date.now() >= deadline) throw err;
        await sleep(20);
      }
    }
  } catch (err) {
    db.close();
    throw err;
  }
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      try {
        if (db.inTransaction) db.exec("ROLLBACK");
      } finally {
        db.close();
      }
    },
  };
}

/**
 * Copies the content file alone to `target` (`fs.copyFileSync`, which may reflink on
 * btrfs) and syncs it. The caller holds the write lock. Returns `target`.
 */
export function copyContentFile(paths: Pick<BoardPaths, "contentFile">, target: string): string {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(paths.contentFile, target);
  const fd = fs.openSync(target, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return target;
}

/** A content file's newest commit and how many commits it has, in `dolt_log`'s order (the board's `history()`), and its board id. */
export interface ContentHead {
  head: string;
  commits: number;
  /** The board id the content names; null when its board row cannot be read. */
  boardId: string | null;
}

/**
 * Reads `file`'s head and commit count on a connection of its own. Opening a doltlite
 * file can change its bytes when the connection is collected, and leaves a lock file
 * beside it, so a file that must stay byte-for-byte as it is (a backup's copy) is never
 * given here: the caller copies it to a scratch folder and reads the scratch copy.
 */
export function readContentHead(file: string): ContentHead {
  if (!fs.existsSync(file)) throw new Error(`${file} does not exist`);
  const db = openDoltlite(file, { busyTimeoutMs: LOCK_BUSY_TIMEOUT_MS });
  try {
    const rows = db.prepare("SELECT commit_hash FROM dolt_log").all() as { commit_hash: string }[];
    if (rows.length === 0) throw new Error(`${file} has no commits`);
    let boardId: string | null = null;
    try {
      const row = db.prepare("SELECT board_id FROM board WHERE id = 1").get() as { board_id?: unknown } | undefined;
      boardId = typeof row?.board_id === "string" ? row.board_id : null;
    } catch {
      boardId = null;
    }
    return { head: rows[0].commit_hash, commits: rows.length, boardId };
  } finally {
    db.close();
  }
}
