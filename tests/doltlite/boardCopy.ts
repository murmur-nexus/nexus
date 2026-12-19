// Helpers for the board-copy contract (boardCopy.test.ts): a plain dump of every board-content read,
// a copy of the content file alone, the POSIX locks held on it, and the ticker's counter.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { boardPaths, type BoardService } from "../../src/transit/board/index.js";
import { doltliteLockFile } from "../../src/transit/board/doltliteFile.js";

export { dumpBoard, type BoardDump, type CardDump } from "../../src/transit/board/boardDump.js";

/** DOLTLITE_COPY_SECS, default 30: how long each live-copy loop runs at least. */
export function copySecs(): number {
  const raw = process.env.DOLTLITE_COPY_SECS;
  if (raw === undefined || raw === "") return 30;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`DOLTLITE_COPY_SECS must be a positive number, got "${raw}"`);
  return n;
}

const CHUNK = 64 * 1024;

/**
 * Copies `<src>/.nexus/transit/board/content.doltlite` alone to the same place under `dst`, creating
 * the directories, fsyncs it and returns its path. `whole` is `fs.copyFileSync` (on btrfs the kernel
 * may make it a reflink); `chunked` reads the source in 64 KiB `fs.readSync` chunks, as scp or rsync
 * read a file that is being written.
 */
export function copyContentFile(srcProjectDir: string, dstProjectDir: string, method: "whole" | "chunked"): string {
  const src = boardPaths(srcProjectDir).contentFile;
  const dst = boardPaths(dstProjectDir).contentFile;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (method === "whole") {
    fs.copyFileSync(src, dst);
  } else {
    const input = fs.openSync(src, "r");
    try {
      const output = fs.openSync(dst, "w");
      try {
        const buf = Buffer.alloc(CHUNK);
        for (;;) {
          const n = fs.readSync(input, buf, 0, CHUNK, null);
          if (n === 0) break;
          let written = 0;
          while (written < n) written += fs.writeSync(output, buf, written, n - written);
        }
      } finally {
        fs.closeSync(output);
      }
    } finally {
      fs.closeSync(input);
    }
  }
  const fd = fs.openSync(dst, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return dst;
}

/**
 * The `/proc/locks` lines on `contentFile` or doltlite's sidecar beside it, matched on the inode
 * number (the device field is `MAJ:MIN:INODE`, hex:hex:decimal). Linux only; a missing sidecar
 * matches nothing.
 */
export function contentLocksHeld(contentFile: string): string[] {
  const inodes = new Set<string>();
  for (const file of [contentFile, doltliteLockFile(contentFile)]) {
    try {
      inodes.add(String(fs.statSync(file, { bigint: true }).ino));
    } catch {
      // Not there: nothing can lock it.
    }
  }
  return fs
    .readFileSync("/proc/locks", "utf8")
    .split("\n")
    .filter((line) => {
      const field = line.trim().split(/\s+/).find((f) => /^[0-9a-f]+:[0-9a-f]+:\d+$/i.test(f));
      return field !== undefined && inodes.has(field.split(":")[2]);
    });
}

/** Card 51's `n` field, as the ticker last set it; 0 before its first pass. */
export async function readTicked(board: BoardService): Promise<number> {
  const card = await board.findCard({ number: 51 });
  if (card === null) throw new Error("the board has no card 51");
  const value = (await board.getFields(card.cardId)).find((f) => f.name === "n")?.value ?? null;
  if (value === null) return 0;
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`card 51's n is ${JSON.stringify(value)}, not a whole number`);
  return n;
}

/** `stat -f -c %T` of `dir`, as the doc records it; "unknown" where stat is missing. */
export function filesystemType(dir: string): string {
  try {
    return execText("stat", ["-f", "-c", "%T", dir]).trim();
  } catch {
    return "unknown";
  }
}

/**
 * Whether `file`'s extents are shared with another file (`filefrag -v` flags them `shared`), so a
 * whole copy was a reflink: "yes", "no", or "unknown" where filefrag is missing or fails.
 */
export function sharesExtents(file: string): "yes" | "no" | "unknown" {
  try {
    return /\bshared\b/.test(execText("filefrag", ["-v", file])) ? "yes" : "no";
  } catch {
    return "unknown";
  }
}

function execText(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

/** Host load for the record: the 1, 5 and 15 minute load averages. */
export function loadAverage(): string {
  return os.loadavg().map((n) => n.toFixed(1)).join(" ");
}
