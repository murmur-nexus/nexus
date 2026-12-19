import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { BoardMovedOutError } from "./errors.js";
import type { BoardPaths } from "./types.js";
import { errorMessage, isRecord } from "../../util.js";

// The moved-out marker, `board/moved-out.json`: written by `nexus transit board backup
// --move` on the copy the backup was taken from, so the backup is the board's one home
// until it is restored. A copy with the marker refuses every write: the content store
// asks before every write and again inside the write's transaction, after BEGIN
// IMMEDIATE, so a writer that waited on the content write lock while the marker was
// written still refuses; claims, subscribes and unsubscribes refuse too, and the CLI
// refuses `tick`, `run`, `daemon` and every command that writes. Reads still work. The
// file lives under `board/`, which the board's .gitignore keeps out of git, and it never
// travels with a backup. Deleting it by hand makes the copy writable again.

/** The marker's file name, under the board directory. */
export const MOVED_OUT_FILE = "moved-out.json";

/** A host and folder: the host name, the login user (null when unknown) and a real path. */
export interface MovePlace {
  host: string;
  user: string | null;
  dir: string;
}

/** This copy was moved out to a backup. */
export interface MovedMarker {
  kind: "moved";
  boardId: string;
  /** Epoch ms the copy was marked. */
  at: number;
  actor: string;
  /** The head and commit count the backup copied. */
  head: string;
  commits: number;
  /** Where the backup was written: the host, user and the backup folder's real path. */
  to: MovePlace;
  /** The backup folder's real path, as `nexus transit board restore` takes it. */
  backup: string;
}

/** A marker file that is there but cannot be read as one: the copy stays read only. */
export interface UnreadableMarker {
  kind: "unreadable";
  problem: string;
}

export type MovedOutMarker = MovedMarker | UnreadableMarker;

/** Parses a marker's JSON text; one that cannot be read is `kind: "unreadable"`. */
export function parseMovedOut(text: string): MovedOutMarker {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { kind: "unreadable", problem: `it is not JSON: ${errorMessage(err)}` };
  }
  if (!isRecord(value)) return { kind: "unreadable", problem: "it is not a JSON object" };
  const to = value.to;
  if (
    value.kind === "moved" &&
    typeof value.boardId === "string" &&
    typeof value.at === "number" &&
    typeof value.actor === "string" &&
    typeof value.head === "string" &&
    typeof value.commits === "number" &&
    typeof value.backup === "string" &&
    isRecord(to) &&
    typeof to.host === "string" &&
    typeof to.dir === "string"
  ) {
    return {
      kind: "moved",
      boardId: value.boardId,
      at: value.at,
      actor: value.actor,
      head: value.head,
      commits: value.commits,
      to: { host: to.host, user: typeof to.user === "string" ? to.user : null, dir: to.dir },
      backup: value.backup,
    };
  }
  return { kind: "unreadable", problem: `it is not a moved-out marker (kind ${JSON.stringify(value.kind)})` };
}

/** The board's moved-out marker, or null when this copy is the board's home. */
export function readMovedOut(paths: Pick<BoardPaths, "movedOutFile">): MovedOutMarker | null {
  let text: string;
  try {
    text = fs.readFileSync(paths.movedOutFile, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { kind: "unreadable", problem: errorMessage(err) };
  }
  return parseMovedOut(text);
}

/** Writes the marker in one rename, synced, so a reader sees all of it or none. */
export function writeMovedOut(paths: Pick<BoardPaths, "movedOutFile">, marker: MovedMarker): void {
  const dir = path.dirname(paths.movedOutFile);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${MOVED_OUT_FILE}.${process.pid}.${randomBytes(6).toString("hex")}`);
  const fd = fs.openSync(temp, "w", 0o644);
  try {
    fs.writeSync(fd, `${JSON.stringify(marker, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, paths.movedOutFile);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
  syncDir(dir);
}

/** Removes the marker; nothing when there is none. */
export function removeMovedOut(paths: Pick<BoardPaths, "movedOutFile">): void {
  fs.rmSync(paths.movedOutFile, { force: true });
  syncDir(path.dirname(paths.movedOutFile));
}

function syncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // A directory that cannot be opened for sync (or is gone) is not worth failing for.
  }
}

/** `YYYY-MM-DD HH:MM UTC`. */
export function utcMinuteOf(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** `<host>:<dir>`. */
export function placeText(place: Pick<MovePlace, "host" | "dir">): string {
  return `${place.host}:${place.dir}`;
}

/** Why this copy refuses writes, naming the backup it moved out to: the text of BoardMovedOutError. */
export function movedOutMessage(marker: MovedOutMarker): string {
  if (marker.kind === "unreadable") {
    return `this board's moved-out marker cannot be read (${marker.problem}); this copy is read only until it is fixed or removed`;
  }
  return (
    `this board was moved out to the backup ${placeText({ host: marker.to.host, dir: marker.backup })} on ${utcMinuteOf(marker.at)}, by ${marker.actor}; ` +
    `this copy is read only. Restore that backup where the board should run: nexus transit board restore ${marker.backup}`
  );
}

/** The note a read prints on stderr: {@link movedOutMessage} up to and including "read only". */
export function movedOutNote(marker: MovedOutMarker): string {
  const text = movedOutMessage(marker);
  const at = text.indexOf("read only");
  return at < 0 ? text : text.slice(0, at + "read only".length);
}

/** The error every write on a copy with `marker` rejects with. */
export function movedOutError(marker: MovedOutMarker): BoardMovedOutError {
  return new BoardMovedOutError(marker, movedOutMessage(marker));
}
