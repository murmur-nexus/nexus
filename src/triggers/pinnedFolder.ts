// One folder under a work folder, held so that a link swapped in after it was checked
// cannot redirect what is done there.
//
// Node has no openat. On Linux, a directory opened as a file descriptor can be named
// `/proc/self/fd/<fd>`, and a name under that path is looked up inside the directory the
// descriptor holds, whatever has since been renamed or linked at the folder's path. So
// in fd mode each part of the folder is opened through its parent's descriptor with
// O_NOFOLLOW (a part that is a link is refused), only the last descriptor is kept, and
// every read, create, rename, unlink and mkdir names `/proc/self/fd/<fd>/<name>`.
//
// Without `/proc/self/fd` (checked mode) the same walk is done by path, recording each
// part's device and inode, and every operation checks them again just before and just
// after it acts. That narrows the window to the gap between a check and the operation
// beside it; it does not close it.
//
// The root itself is the person's chosen folder and may be reached through a link.

import fs from "node:fs";
import path from "node:path";

import { folderRefused } from "./words.js";

/** The folder became a link or a non-folder after it was checked. */
export class TriggerFolderRefused extends Error {}

/** @internal Test seams: force checked mode, and act between the walk and the first operation. */
export interface PinnedFolderInternals {
  /** false: checked mode even where `/proc/self/fd` works. */
  procFd?: boolean;
  /** Runs once the last part is open, before the folder is handed back. */
  afterPin?: () => void;
}

const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const DIR_FLAGS = fs.constants.O_RDONLY | O_DIRECTORY;

let procFdCached: boolean | null = null;

/**
 * Whether a directory descriptor can be named as `/proc/self/fd/<fd>` here: `/` is
 * opened as a directory and the path's inode compared with the descriptor's. Cached per
 * process.
 */
export function procFdUsable(): boolean {
  if (procFdCached !== null) return procFdCached;
  let fd: number | null = null;
  try {
    fd = fs.openSync("/", DIR_FLAGS);
    const byPath = fs.statSync(`/proc/self/fd/${fd}`);
    const byFd = fs.fstatSync(fd);
    procFdCached = byPath.ino === byFd.ino && byPath.dev === byFd.dev && byPath.isDirectory();
  } catch {
    procFdCached = false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  return procFdCached;
}

function code(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/** Throws TypeError unless `name` is one path part. */
function checkName(name: string): void {
  if (typeof name !== "string" || name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
    throw new TypeError(`not a single path part: ${JSON.stringify(name)}`);
  }
}

interface CheckedPart {
  path: string;
  dev: number;
  ino: number;
  /** The root may be a link: it is compared by stat, every part below it by lstat. */
  follow: boolean;
}

export class PinnedFolder {
  /** `path.join(root, ...parts)`: for messages; never used to reach the folder in fd mode. */
  readonly path: string;
  readonly mode: "fd" | "checked";
  /** The folder's device and inode when it was pinned. */
  readonly dev: number;
  readonly ino: number;
  private fd: number | null;
  private readonly parts: readonly CheckedPart[];
  private closed = false;

  private constructor(folder: string, mode: "fd" | "checked", fd: number | null, parts: readonly CheckedPart[], id: { dev: number; ino: number }) {
    this.path = folder;
    this.mode = mode;
    this.fd = fd;
    this.parts = parts;
    this.dev = id.dev;
    this.ino = id.ino;
  }

  /**
   * Pins `<root>/<parts…>`. `{ missing }`: a part is not there (only without `create`;
   * with it, missing parts are made as real folders). `{ refused }`: a part is a link or
   * not a folder.
   */
  static open(
    root: string,
    parts: readonly string[],
    options: { create: boolean; internals?: PinnedFolderInternals },
  ): PinnedFolder | { missing: string } | { refused: string } {
    for (const part of parts) checkName(part);
    const useFd = options.internals?.procFd !== false && procFdUsable();
    const opened = useFd ? openByFd(root, parts, options.create) : openChecked(root, parts, options.create);
    if (!(opened instanceof PinnedFolder)) return opened;
    try {
      options.internals?.afterPin?.();
    } catch (err) {
      opened.close();
      throw err;
    }
    return opened;
  }

  /** @internal */
  static make(folder: string, mode: "fd" | "checked", fd: number | null, parts: readonly CheckedPart[], id: { dev: number; ino: number }): PinnedFolder {
    return new PinnedFolder(folder, mode, fd, parts, id);
  }

  private at(name: string): string {
    checkName(name);
    if (this.closed) throw new TypeError("this folder is closed");
    return this.mode === "fd" ? `/proc/self/fd/${this.fd}/${name}` : path.join(this.path, name);
  }

  /** Checked mode: throws TriggerFolderRefused when any part is no longer what was pinned. */
  private verify(): void {
    if (this.mode === "fd") return;
    for (const part of this.parts) {
      let stat: fs.Stats;
      try {
        stat = part.follow ? fs.statSync(part.path) : fs.lstatSync(part.path);
      } catch {
        throw new TriggerFolderRefused(folderRefused(part.path));
      }
      if (!stat.isDirectory() || stat.dev !== part.dev || stat.ino !== part.ino) throw new TriggerFolderRefused(folderRefused(part.path));
    }
  }

  /** Runs `fn` on the full name of `name`, checked before and after in checked mode. */
  private act<T>(name: string, fn: (full: string) => T): T {
    const full = this.at(name);
    this.verify();
    const result = fn(full);
    this.verify();
    return result;
  }

  /** The folder's names. */
  readdir(): string[] {
    if (this.closed) throw new TypeError("this folder is closed");
    this.verify();
    const names = fs.readdirSync(this.mode === "fd" ? `/proc/self/fd/${this.fd}` : this.path);
    this.verify();
    return names;
  }

  /** `name`'s own stat (a link is not followed); null when it is not there. */
  lstat(name: string): fs.Stats | null {
    return this.act(name, (full) => {
      try {
        return fs.lstatSync(full);
      } catch (err) {
        if (code(err) === "ENOENT") return null;
        throw err;
      }
    });
  }

  /**
   * `name`'s bytes when it is a regular file reached without following a link, no
   * larger than `maxBytes`, and with `singleLink`, with no other name. Null when it is
   * not there.
   */
  readSmall(name: string, maxBytes: number, options: { singleLink?: boolean } = {}): Buffer | { unreadable: string } | null {
    return this.act(name, (full) => {
      let fd: number;
      try {
        fd = fs.openSync(full, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      } catch (err) {
        const c = code(err);
        if (c === "ENOENT") return null;
        return { unreadable: c === "ELOOP" ? "a link, not a file" : `cannot be opened (${c ?? String(err)})` };
      }
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) return { unreadable: "not a regular file" };
        if (options.singleLink && stat.nlink !== 1) return { unreadable: "more than one name" };
        const tooBig = { unreadable: `larger than ${Math.floor(maxBytes / 1024)} KiB` };
        if (stat.size > maxBytes) return tooBig;
        const buf = Buffer.alloc(maxBytes + 1);
        let n = 0;
        while (n < buf.length) {
          const got = fs.readSync(fd, buf, n, buf.length - n, n);
          if (got === 0) break;
          n += got;
        }
        if (n > maxBytes) return tooBig;
        return buf.subarray(0, n);
      } finally {
        fs.closeSync(fd);
      }
    });
  }

  /** Creates `name`, which must not exist (a link there is not followed), writes `data`, fsyncs and closes it. */
  createExclusive(name: string, data: string | Buffer, mode: number): void {
    this.act(name, (full) => {
      const fd = fs.openSync(full, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, mode);
      try {
        fs.writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    });
  }

  /** Renames `from` to `to` in this folder; whatever `to` names (a link included) is replaced, never followed. */
  rename(from: string, to: string): void {
    const target = this.at(to);
    this.act(from, (full) => fs.renameSync(full, target));
  }

  unlink(name: string): void {
    this.act(name, (full) => fs.unlinkSync(full));
  }

  /** Removes `name` when it is an empty folder; false when it is not one, is not empty, or is gone. */
  rmdirEmpty(name: string): boolean {
    return this.act(name, (full) => {
      try {
        fs.rmdirSync(full);
        return true;
      } catch {
        return false;
      }
    });
  }

  mkdir(name: string): void {
    this.act(name, (full) => fs.mkdirSync(full));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.fd !== null) fs.closeSync(this.fd);
    this.fd = null;
  }
}

function openByFd(root: string, parts: readonly string[], create: boolean): PinnedFolder | { missing: string } | { refused: string } {
  let fd: number;
  try {
    fd = fs.openSync(root, DIR_FLAGS);
  } catch (err) {
    if (code(err) === "ENOENT" && !create) return { missing: root };
    return { refused: folderRefused(root) };
  }
  let here = root;
  try {
    for (const part of parts) {
      here = path.join(here, part);
      const child = `/proc/self/fd/${fd}/${part}`;
      let next: number | null = null;
      for (let attempt = 0; next === null; attempt++) {
        try {
          next = fs.openSync(child, DIR_FLAGS | O_NOFOLLOW);
        } catch (err) {
          const c = code(err);
          if (c !== "ENOENT" || attempt > 0) return { refused: folderRefused(here) };
          if (!create) return { missing: here };
          try {
            fs.mkdirSync(child);
          } catch (mkErr) {
            // Another process made it first: open what is there, as anything else would be.
            if (code(mkErr) !== "EEXIST") return { refused: folderRefused(here) };
          }
        }
      }
      fs.closeSync(fd);
      fd = next;
    }
    const stat = fs.fstatSync(fd);
    if (!stat.isDirectory()) return { refused: folderRefused(here) };
    const pinned = PinnedFolder.make(here, "fd", fd, [], { dev: stat.dev, ino: stat.ino });
    fd = -1;
    return pinned;
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}

function openChecked(root: string, parts: readonly string[], create: boolean): PinnedFolder | { missing: string } | { refused: string } {
  const checked: CheckedPart[] = [];
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(root);
  } catch (err) {
    if (code(err) === "ENOENT" && !create) return { missing: root };
    return { refused: folderRefused(root) };
  }
  if (!rootStat.isDirectory()) return { refused: folderRefused(root) };
  checked.push({ path: root, dev: rootStat.dev, ino: rootStat.ino, follow: true });
  let here = root;
  let last = rootStat;
  for (const part of parts) {
    here = path.join(here, part);
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(here);
    } catch (err) {
      if (code(err) !== "ENOENT") return { refused: folderRefused(here) };
    }
    if (stat === null) {
      if (!create) return { missing: here };
      try {
        fs.mkdirSync(here);
      } catch (err) {
        if (code(err) !== "EEXIST") return { refused: folderRefused(here) };
      }
      try {
        stat = fs.lstatSync(here);
      } catch {
        return { refused: folderRefused(here) };
      }
    }
    if (!stat.isDirectory()) return { refused: folderRefused(here) };
    checked.push({ path: here, dev: stat.dev, ino: stat.ino, follow: false });
    last = stat;
  }
  return PinnedFolder.make(here, "checked", null, checked, { dev: last.dev, ino: last.ino });
}
