import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { DisplayItem } from "./state.js";
import { readAttachments } from "./attachments.js";
import { withFileLock } from "./transit/board/fileLock.js";
import { isRecord } from "./util.js";

/**
 * What the files under `<workdir>/.murmur/nexus-history/` share: where they live, the
 * cap on their size, how one is read and written beside other windows, and how a saved
 * display item is checked. The presentation history and the open turns both read and
 * write there, and each needs the other's reader, so the shared rules sit here rather
 * than in either.
 */

/** The size over which a history file is neither written whole nor read. */
export const MAX_BYTES = 10 * 1024 * 1024;

/** The folder a context's history files go in, and the file-name-safe form of its id. */
export function historyDir(workdir: string, contextId: string): { dir: string; safeId: string } {
  return {
    dir: path.join(workdir, ".murmur", "nexus-history"),
    safeId: contextId.replace(/[^a-zA-Z0-9_-]/g, "_"),
  };
}

/**
 * Runs one read, merge and write of a history file with every other window of this
 * project folder kept out. The lock file sits beside `nexus-history/`, not in it.
 */
export function withHistoryLock<T>(workdir: string, fn: () => T): T {
  return withFileLock(path.join(workdir, ".murmur", "nexus-history.lock"), fn);
}

/**
 * A history file's parsed JSON, or undefined when there is none to use: absent, over the
 * cap, or not JSON. Any other read error is thrown, so that a save does not take a file it
 * could not read for an empty one and replace it.
 */
export function readHistoryFile(file: string): unknown {
  let text: string;
  try {
    if (fs.statSync(file).size > MAX_BYTES) return undefined;
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Replaces a history file whole, so a reader never sees part of one. */
export function writeHistoryFile(file: string, body: string): void {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, body, { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch { /* never written */ }
    throw err;
  }
}

function isToolOutcome(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.isError === "boolean"
    && (value.exitCode === null || (typeof value.exitCode === "number" && Number.isFinite(value.exitCode)))
    && (value.durationMs === null || (typeof value.durationMs === "number" && Number.isFinite(value.durationMs) && value.durationMs >= 0))
    && (value.truncated === undefined || typeof value.truncated === "boolean")
    && (value.toolCallId === null || typeof value.toolCallId === "string");
}

export function isDisplayItem(value: unknown): value is DisplayItem {
  if (!isRecord(value)) return false;
  if (value.kind === "text" || value.kind === "thinking") {
    return typeof value.content === "string" && typeof value.complete === "boolean";
  }
  // "pending" is live-frame only and is rejected here with every other unknown kind.
  if (value.kind !== "tool") return false;
  return typeof value.source === "string"
    && typeof value.summary === "string"
    && (value.fenceSource === undefined || value.fenceSource === null || typeof value.fenceSource === "string")
    && (value.outcome === undefined || isToolOutcome(value.outcome));
}

/**
 * The items with each tool item's `attachments` reduced to its valid entries, and
 * dropped where none is left — a file edited by hand, or written by a later version,
 * loses a bad entry rather than the turn.
 */
export function withValidAttachments(items: readonly DisplayItem[]): DisplayItem[] {
  return items.map((item): DisplayItem => {
    if (item.kind !== "tool" || !("attachments" in item)) return item;
    const { attachments, ...rest } = item;
    const valid = readAttachments({ attachments });
    return valid.length > 0 ? { ...rest, attachments: valid } : rest;
  });
}
