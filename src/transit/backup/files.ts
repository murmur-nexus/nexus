import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The files a board backup carries besides its content and its cards' work: the
// board's process files under `.nexus/transit/`, and each card's script logs and
// deliverables files under `.nexus/transit/scripts/<cardId>/`. A backup folder
// holds the cards' work, so its directories are 0700 and its files 0600.

/** A file the walk found and left out, and why. `rel` is relative to `.nexus/transit/`, `/` separated. */
export interface LeftOut {
  rel: string;
  why: string;
}

/** A regular file to carry: `rel` relative to `.nexus/transit/`, `/` separated, and its permission bits. */
interface CarriedFile {
  rel: string;
  mode: number;
}

const LAUNCH_MANIFESTS = new Set(["murmur.nexus-launch.yaml", "murmur.nexus-chat.yaml"]);
const MODEL_MANIFEST = /\.nexus-model-.*\.yaml$/;
const LEFT_OUT_DIRS = new Set([".git", ".murmur"]);
/** The workspace locations file (`WORKSPACE_LOCATIONS_FILE`): this host's absolute workspace paths. */
const HOST_FILES = new Map([["workspace-locations.json", "this host's workspace locations"]]);

/** Whether `name`, a top-level entry of `.nexus/transit/scripts/`, is a card's own folder of script output. */
function isCardScriptsDir(name: string): boolean {
  return name.startsWith("crd_");
}

/**
 * The board's process files under `transitDir` (`.nexus/transit/`), sorted: everything
 * but `board/` and `scripts/crd_*` (carried apart, or not at all), and what is left out
 * with a reason: the launch manifests nexus writes (`murmur.nexus-launch.yaml`,
 * `murmur.nexus-chat.yaml`, `*.nexus-model-*.yaml`) and `.git/` and `.murmur/` folders at
 * any depth, `workspace-locations.json`, symlinks and special files.
 */
export function processFiles(transitDir: string): { files: CarriedFile[]; leftOut: LeftOut[] } {
  const files: CarriedFile[] = [];
  const leftOut: LeftOut[] = [];
  const visit = (rel: string): void => {
    const abs = rel === "" ? transitDir : path.join(transitDir, rel);
    for (const name of fs.readdirSync(abs).sort()) {
      const r = rel === "" ? name : `${rel}/${name}`;
      if (r === "board") continue;
      if (rel === "scripts" && isCardScriptsDir(name)) continue;
      const st = fs.lstatSync(path.join(transitDir, r));
      if (st.isSymbolicLink()) {
        leftOut.push({ rel: r, why: "a symlink" });
      } else if (st.isDirectory()) {
        if (LEFT_OUT_DIRS.has(name)) leftOut.push({ rel: `${r}/`, why: `a ${name} folder` });
        else visit(r);
      } else if (!st.isFile()) {
        leftOut.push({ rel: r, why: "not a regular file" });
      } else if (LAUNCH_MANIFESTS.has(name) || MODEL_MANIFEST.test(name)) {
        leftOut.push({ rel: r, why: "nexus writes it at launch" });
      } else if (rel === "" && HOST_FILES.has(name)) {
        leftOut.push({ rel: r, why: HOST_FILES.get(name)! });
      } else {
        files.push({ rel: r, mode: st.mode & 0o777 });
      }
    }
  };
  if (fs.existsSync(transitDir)) visit("");
  return { files, leftOut };
}

/**
 * Card `cardId`'s script output files under `<transitDir>/scripts/<cardId>/`, sorted,
 * relative to `transitDir`; symlinks and special files are left out with a reason.
 */
export function cardScriptFiles(transitDir: string, cardId: string): { files: CarriedFile[]; leftOut: LeftOut[] } {
  const files: CarriedFile[] = [];
  const leftOut: LeftOut[] = [];
  const visit = (rel: string): void => {
    for (const name of fs.readdirSync(path.join(transitDir, rel)).sort()) {
      const r = `${rel}/${name}`;
      const st = fs.lstatSync(path.join(transitDir, r));
      if (st.isSymbolicLink()) leftOut.push({ rel: r, why: "a symlink" });
      else if (st.isDirectory()) visit(r);
      else if (!st.isFile()) leftOut.push({ rel: r, why: "not a regular file" });
      else files.push({ rel: r, mode: st.mode & 0o777 });
    }
  };
  const dir = `scripts/${cardId}`;
  const st = lstatOrNull(path.join(transitDir, dir));
  if (st?.isDirectory()) visit(dir);
  return { files, leftOut };
}

export function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/** Makes `dir` and any missing parent with `mode`; returns the first directory it made, or null when `dir` was there. */
export function makeDirs(dir: string, mode: number): string | null {
  let first: string | null = null;
  const missing: string[] = [];
  let at = path.resolve(dir);
  while (lstatOrNull(at) === null) {
    missing.unshift(at);
    const parent = path.dirname(at);
    if (parent === at) break;
    at = parent;
  }
  for (const d of missing) {
    fs.mkdirSync(d, { mode });
    fs.chmodSync(d, mode);
    first ??= d;
  }
  return first;
}

/** Copies `from` to `to` (no overwrite) with `mode`, its parents made 0700, and syncs it. */
export function copyFileTo(from: string, to: string, mode: number): void {
  makeDirs(path.dirname(to), 0o700);
  fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(to, mode);
  const fd = fs.openSync(to, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Sets every directory under `dir` (and `dir`) to 0700 and every regular file to 0600; symlinks are not followed. */
export function lockDownTree(dir: string): void {
  fs.chmodSync(dir, 0o700);
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.lstatSync(p);
    if (st.isDirectory()) lockDownTree(p);
    else if (st.isFile()) fs.chmodSync(p, 0o600);
  }
}

/** The real path of `p`, or of its nearest existing ancestor with the rest joined on. */
export function realPathOfMaybe(p: string): string {
  const rest: string[] = [];
  let at = path.resolve(p);
  for (;;) {
    try {
      return path.join(fs.realpathSync(at), ...rest);
    } catch {
      const parent = path.dirname(at);
      if (parent === at) return path.resolve(p);
      rest.unshift(path.basename(at));
      at = parent;
    }
  }
}

/** Whether `inner` is `outer` or inside it; both absolute. */
export function isWithin(inner: string, outer: string): boolean {
  const rel = path.relative(outer, inner);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** The login user's name, or null when it cannot be read. */
export function loginUser(): string | null {
  try {
    return os.userInfo().username || null;
  } catch {
    return null;
  }
}
