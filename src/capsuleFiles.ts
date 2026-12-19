// Folders nexus places in the capsule's work folder so the capsule can read them.
//
// A capsule runs under its own HOME and a filesystem scope of its work folder, so a
// folder elsewhere on the host is out of its reach; a copy under the work folder is
// not. Copies go under `<workdir>/.nexus/sent/<key>/`, which carries its own
// `.gitignore` so they never show up in the project's git status. This file knows
// nothing of what it copies: a caller names the folder and a key.
//
// The work folder is writable by the capsule, so nothing here trusts what it finds
// there: a symlink where a folder of ours should be is refused, files are created
// exclusively, and `.git` is never copied (a `.git` in the work folder is config and
// hooks the host's git would run).

import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "./util.js";

/** Relative to the work folder. */
export const CAPSULE_FILES_DIR = path.join(".nexus", "sent");

export const CAPSULE_FILES_LIMITS = { files: 1000, bytes: 20 * 1024 * 1024 } as const;

interface CapsuleFilesLimits {
  readonly files: number;
  readonly bytes: number;
}

export type PlacedFiles =
  /** `dir` is absolute; `copied` is false when an unchanged earlier copy was kept. */
  | { kind: "placed"; dir: string; copied: boolean }
  /** This window has no work folder on this machine: nothing was written. */
  | { kind: "unavailable" }
  /** Over the limits: nothing was written. */
  | { kind: "too-large"; files: number; bytes: number }
  | { kind: "failed"; reason: string };

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// The walk stops counting this far past a limit, so a link to a huge tree cannot
// hold the window; the counts reported are then a floor.
const COUNT_CEILING = 10;

interface WalkedEntry {
  /** Relative to the source folder, "/"-separated. */
  rel: string;
  /** The path to read it from, links included. */
  from: string;
  dir: boolean;
}

interface Walk {
  entries: WalkedEntry[];
  files: number;
  bytes: number;
  fingerprint: string;
}

function walk(sourceDir: string, limits: CapsuleFilesLimits): Walk {
  const entries: WalkedEntry[] = [];
  const signature: string[] = [];
  const visited = new Set<string>([fs.realpathSync(sourceDir)]);
  let files = 0;
  let bytes = 0;
  const overCeiling = () => files > limits.files * COUNT_CEILING || bytes > limits.bytes * COUNT_CEILING;
  const visit = (dir: string, rel: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (overCeiling()) return;
      if (name === ".git") continue;
      const from = path.join(dir, name);
      const childRel = rel === "" ? name : `${rel}/${name}`;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(from);
      } catch {
        continue; // a link that leads nowhere
      }
      if (stat.isDirectory()) {
        const real = fs.realpathSync(from);
        if (visited.has(real)) continue;
        visited.add(real);
        entries.push({ rel: childRel, from, dir: true });
        signature.push(`${childRel}/`);
        visit(from, childRel);
      } else if (stat.isFile()) {
        files++;
        bytes += stat.size;
        entries.push({ rel: childRel, from, dir: false });
        signature.push(`${childRel}|${stat.size}|${stat.mtimeMs}`);
      }
    }
  };
  visit(sourceDir, "");
  return { entries, files, bytes, fingerprint: signature.join("\n") };
}

/** Creates `dir` if missing; refuses anything there that is not a real folder. */
function ensureRealDir(dir: string): void {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    fs.mkdirSync(dir);
    return;
  }
  if (!stat.isDirectory()) throw new Error(`${dir} is not a folder`);
}

/** Makes `<root>/.gitignore` a regular file holding `*`, replacing anything else there. */
function ensureIgnoreFile(root: string): void {
  const file = path.join(root, ".gitignore");
  try {
    if (fs.lstatSync(file).isFile() && fs.readFileSync(file, "utf8") === "*\n") return;
    fs.rmSync(file, { force: true });
  } catch {
    // missing
  }
  fs.writeFileSync(file, "*\n", { flag: "wx" });
}

/**
 * One window's placements. Each key is copied once per session, and again when the
 * source folder's files change; copies stay on disk when the session ends.
 */
export class CapsuleFilePlacer {
  private readonly root: string | undefined;
  private readonly fingerprints = new Map<string, string>();

  /** `workdir` undefined: a window with no work folder on this machine, which places nothing. */
  constructor(
    workdir: string | undefined,
    private readonly limits: CapsuleFilesLimits = CAPSULE_FILES_LIMITS,
  ) {
    this.root = workdir === undefined ? undefined : path.join(path.resolve(workdir), CAPSULE_FILES_DIR);
  }

  /** Copies `sourceDir` to `<workdir>/.nexus/sent/<key>/`. Never throws. */
  place(sourceDir: string, key: string): PlacedFiles {
    const root = this.root;
    if (root === undefined) return { kind: "unavailable" };
    const segments = key.split("/");
    if (!segments.every((s) => SEGMENT.test(s))) return { kind: "failed", reason: `"${key}" is not a usable name` };
    const dest = path.join(root, ...segments);
    if (!dest.startsWith(root + path.sep)) return { kind: "failed", reason: `"${key}" is not a usable name` };

    let walked: Walk;
    try {
      walked = walk(sourceDir, this.limits);
    } catch (err) {
      return { kind: "failed", reason: errorMessage(err) };
    }
    if (walked.files > this.limits.files || walked.bytes > this.limits.bytes) {
      return { kind: "too-large", files: walked.files, bytes: walked.bytes };
    }
    if (this.fingerprints.get(key) === walked.fingerprint && isRealDir(dest)) {
      return { kind: "placed", dir: dest, copied: false };
    }

    this.fingerprints.delete(key);
    try {
      ensureRealDir(path.dirname(root));
      ensureRealDir(root);
      ensureIgnoreFile(root);
      let parent = root;
      for (const segment of segments.slice(0, -1)) {
        parent = path.join(parent, segment);
        ensureRealDir(parent);
      }
      fs.rmSync(dest, { recursive: true, force: true });
      fs.mkdirSync(dest);
      for (const entry of walked.entries) {
        const to = path.join(dest, ...entry.rel.split("/"));
        if (entry.dir) fs.mkdirSync(to);
        else fs.copyFileSync(entry.from, to, fs.constants.COPYFILE_EXCL);
      }
    } catch (err) {
      try {
        if (isRealDir(dest)) fs.rmSync(dest, { recursive: true, force: true });
      } catch {
        // left as is
      }
      return { kind: "failed", reason: errorMessage(err) };
    }
    this.fingerprints.set(key, walked.fingerprint);
    return { kind: "placed", dir: dest, copied: true };
  }
}

function isRealDir(p: string): boolean {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}
