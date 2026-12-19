// Copying a board's files into a card's clone (preset `board_files`,
// transit-preset-spec.md "Board files in the clone"). Everything is checked
// before anything is written: the destinations and `.git/info/exclude` must be
// reached through real folders only, every board file must be readable, and the
// caller's `tracked` check must pass. Then the missing `/<to>` lines go into
// `.git/info/exclude` and each file that is absent or differs is written through
// a temporary file and a rename. Nothing is ever deleted, and nothing outside the
// clone is written. File system only: the caller holds the workspace lock, has
// run the trust check, and asks its own tool whether a destination is tracked.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { WorkspaceError } from "./errors.js";
import { lstatOrNull } from "./paths.js";
import type { BoardFileCopy, BoardFilesResult, RefreshedBoardFile } from "./types.js";
import { errorMessage } from "../../util.js";

type Refusal = Extract<BoardFilesResult, { outcome: "refused" }>;

/** The anchored `.git/info/exclude` pattern that keeps `to` out of git. */
export function boardFileExcludeLine(to: string): string {
  return `/${to}`;
}

/**
 * The new `.git/info/exclude` bytes once every `tos` line is in it, or null
 * when each already is. Appends the missing lines in order after the existing
 * bytes, adding a newline first when they lack one at the end; keeps every
 * other byte. A line counts as present when a line of the file equals it
 * (ignoring a trailing carriage return).
 */
export function planBoardFileExclude(existing: Buffer | null, tos: readonly string[]): Buffer | null {
  const text = existing === null ? "" : existing.toString("utf8");
  const present = new Set(text.split("\n").map((line) => line.replace(/\r$/, "")));
  const missing: string[] = [];
  for (const to of tos) {
    const line = boardFileExcludeLine(to);
    if (present.has(line)) continue;
    present.add(line);
    missing.push(line);
  }
  if (missing.length === 0) return null;
  const head = existing ?? Buffer.alloc(0);
  const sep = head.length > 0 && head[head.length - 1] !== 0x0a ? "\n" : "";
  return Buffer.concat([head, Buffer.from(`${sep}${missing.join("\n")}\n`, "utf8")]);
}

/**
 * Why `rel` (a `/`-separated path under `ws`) may not be written through, or
 * null: every existing folder on the way must be a real folder, and what is at
 * `rel` itself absent or a regular file.
 */
function unsafeBoardFilePath(ws: string, rel: string): string | null {
  const segments = rel.split("/");
  const why = (text: string) => `${rel} in ${ws} ${text}; nexus writes no board file there`;
  for (let i = 0; i < segments.length; i++) {
    const component = segments.slice(0, i + 1).join("/");
    const seen = lstatOrNull(path.join(ws, ...segments.slice(0, i + 1)));
    if (seen === null) return null;
    const last = i === segments.length - 1;
    if (seen.isSymbolicLink()) return why(last ? "ends at a symbolic link" : `passes through the symbolic link ${component}`);
    if (last) return seen.isFile() ? null : why("is not a regular file");
    if (!seen.isDirectory()) return why(`has ${component}, which is not a folder`);
  }
  return null;
}

interface BoardFileBytes {
  bytes: Buffer;
  mode: number;
}

function readSource(file: BoardFileCopy): BoardFileBytes | string {
  const says = (text: string) => `${file.source} (board_files from ${JSON.stringify(file.from)}) ${text}`;
  let fd: number;
  try {
    fd = fs.openSync(file.source, "r");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return says("is missing");
    return says(`could not be read: ${errorMessage(err)}`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return says("is not a regular file");
    return { bytes: fs.readFileSync(fd), mode: stat.mode & 0o777 };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EISDIR") return says("is not a regular file");
    return says(`could not be read: ${errorMessage(err)}`);
  } finally {
    fs.closeSync(fd);
  }
}

function tempName(dir: string, base: string): string {
  return path.join(dir, `.${base}.nexus-board-${process.pid}-${randomBytes(6).toString("hex")}`);
}

/** Writes `bytes` with `mode` over `dest` through a temporary file beside it and a rename. */
function replaceFile(dest: string, bytes: Buffer, mode: number): void {
  const tmp = tempName(path.dirname(dest), path.basename(dest));
  try {
    fs.writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, dest);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Already renamed, or never made.
    }
    throw err;
  }
}

/** Makes each missing folder on the way to `rel`'s parent, one at a time, checking each again. */
function makeParents(ws: string, rel: string): void {
  const segments = rel.split("/").slice(0, -1);
  for (let i = 0; i < segments.length; i++) {
    const dir = path.join(ws, ...segments.slice(0, i + 1));
    if (lstatOrNull(dir) === null) fs.mkdirSync(dir);
    const seen = lstatOrNull(dir);
    if (seen === null || seen.isSymbolicLink() || !seen.isDirectory()) {
      throw new Error(`${segments.slice(0, i + 1).join("/")} is not a folder after it was made`);
    }
  }
}

function sameFile(dest: string, want: BoardFileBytes): boolean {
  const stat = fs.lstatSync(dest);
  if (!stat.isFile() || (stat.mode & 0o777) !== want.mode || stat.size !== want.bytes.length) return false;
  return fs.readFileSync(dest).equals(want.bytes);
}

/**
 * Copies `files` into the clone at `ws` (steps 2 to 7 of the spec: paths,
 * sources, tracked, exclude, files). `tracked` gets every destination once the
 * paths and sources pass and returns the refusal message for the ones the
 * clone already tracks, or null. A refusal writes nothing; a write that fails
 * throws `WorkspaceError("provider-failed")`.
 */
export async function refreshBoardFilesIn(
  ws: string,
  files: readonly BoardFileCopy[],
  tracked: (tos: readonly string[]) => Promise<string | null>,
): Promise<BoardFilesResult> {
  const refuse = (reason: Refusal["reason"], message: string): Refusal => ({ outcome: "refused", reason, message });
  const tos = files.map((f) => f.to);

  for (const to of tos) {
    const unsafe = unsafeBoardFilePath(ws, to);
    if (unsafe !== null) return refuse("unsafe-path", unsafe);
  }
  const excludeRel = ".git/info/exclude";
  const unsafeExclude = unsafeBoardFilePath(ws, excludeRel);
  if (unsafeExclude !== null) return refuse("unsafe-path", unsafeExclude);
  if (lstatOrNull(path.join(ws, ".git")) === null) {
    return refuse("unsafe-path", `${excludeRel} in ${ws} has .git, which is not a folder; nexus writes no board file there`);
  }

  const wanted: BoardFileBytes[] = [];
  for (const file of files) {
    const read = readSource(file);
    if (typeof read === "string") return refuse("unreadable", read);
    wanted.push(read);
  }

  const held = await tracked(tos);
  if (held !== null) return refuse("tracked", held);

  const failed = (what: string, err: unknown) =>
    new WorkspaceError("provider-failed", `could not write ${what} in ${ws}: ${errorMessage(err)}`, ws, { cause: err });

  const info = path.join(ws, ".git", "info");
  const exclude = path.join(info, "exclude");
  try {
    const existing = lstatOrNull(exclude) === null ? null : fs.readFileSync(exclude);
    const next = planBoardFileExclude(existing, tos);
    if (next !== null) {
      if (lstatOrNull(info) === null) fs.mkdirSync(info);
      const seen = lstatOrNull(info);
      if (seen === null || seen.isSymbolicLink() || !seen.isDirectory()) throw new Error(".git/info is not a folder after it was made");
      const mode = existing === null ? 0o644 : fs.lstatSync(exclude).mode & 0o777;
      replaceFile(exclude, next, mode);
    }
  } catch (err) {
    throw failed(excludeRel, err);
  }

  const changed: RefreshedBoardFile[] = [];
  let unchanged = 0;
  files.forEach((file, i) => {
    const want = wanted[i];
    const dest = path.join(ws, ...file.to.split("/"));
    try {
      const absent = lstatOrNull(dest) === null;
      if (!absent && sameFile(dest, want)) {
        unchanged += 1;
        return;
      }
      makeParents(ws, file.to);
      replaceFile(dest, want.bytes, want.mode);
      changed.push({ to: file.to, from: file.from, change: absent ? "created" : "updated" });
    } catch (err) {
      throw failed(file.to, err);
    }
  });
  return { outcome: "refreshed", files: changed, unchanged };
}
