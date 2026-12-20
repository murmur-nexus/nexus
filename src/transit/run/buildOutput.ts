// Removes the build output a run left behind (`remove_build_output`): cargo
// target folders in its sessions' `tmp/` and `home/`, in the work folders of the
// capsules they delegated to, and in its tmpdir workspace. The rest of a session's
// records folder (the trace, its seal, `logs/`, `out/`, `blobs/`) is its record
// and is never entered.
//
// Nothing here decides anything about the run: whatever goes wrong is a line in
// `problems`.
import { constants, type Dirent } from "node:fs";
import { chmod, lstat, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import path from "node:path";

import { errorMessage } from "../../util.js";

/**
 * The files that mark a folder as build output. Cargo writes `CACHEDIR.TAG`
 * only into a target folder it creates itself, `.rustc_info.json` into every
 * target folder, and `.cargo-lock` into every profile folder.
 */
export const BUILD_OUTPUT_MARKERS: readonly string[] = ["CACHEDIR.TAG", ".rustc_info.json", ".cargo-lock"];

/** The folders of a records folder that the capsule's own commands write. */
const SESSION_FOLDERS = ["tmp", "home"];
/** Starts a session's folder in a records group, as mur names it. */
const SESSION_PREFIX = "ses_";
const UNLINKS_AT_ONCE = 32;

export interface SweepInput {
  sessions: readonly { sessionId: string; recordsDir: string | null }[];
  /** The run's tmpdir workspace; null when it has none or it must be left alone. */
  workspace: string | null;
  /** Absolute paths of the run's attached files: never removed. */
  keep: readonly string[];
}

export interface SweepResult {
  /** Every folder removed. */
  removed: string[];
  /** One line for each thing that could not be removed or looked at. */
  problems: string[];
}

function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/** Nothing is there (any more). */
function isGone(err: unknown): boolean {
  return codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR";
}

function isPermission(err: unknown): boolean {
  return codeOf(err) === "EACCES" || codeOf(err) === "EPERM";
}

/** One starting folder: what is kept below it, and where what happens is written. */
class Sweep {
  constructor(
    /** Real paths under the starting folder, spelled from it. A kept folder keeps all it holds. */
    private readonly kept: readonly string[],
    private readonly out: SweepResult,
  ) {}

  private isKept(p: string): boolean {
    return this.kept.includes(p);
  }

  private holdsKept(dir: string): boolean {
    return this.kept.some((k) => k.startsWith(dir + path.sep));
  }

  /** Removes the marked folders below `dir`; a starting folder that is marked itself loses only its marker files. */
  async walk(dir: string, starting: boolean): Promise<void> {
    if (this.isKept(dir)) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (!isGone(err)) this.out.problems.push(`${dir} could not be read: ${errorMessage(err)}`);
      return;
    }
    const markers = entries.filter((e) => e.isFile() && BUILD_OUTPUT_MARKERS.includes(e.name));
    if (markers.length > 0 && !starting) return this.remove(dir);
    for (const marker of markers) {
      const file = path.join(dir, marker.name);
      if (this.isKept(file)) continue;
      try {
        await unlink(file);
      } catch (err) {
        if (!isGone(err)) this.out.problems.push(`${file} could not be removed: ${errorMessage(err)}`);
      }
    }
    // A Dirent is never the target of a link, so no link is followed.
    for (const entry of entries) if (entry.isDirectory()) await this.walk(path.join(dir, entry.name), false);
  }

  private async remove(dir: string): Promise<void> {
    let errors: unknown[] = [];
    await this.clear(dir, errors);
    if (errors.some(isPermission)) {
      await this.unlock(dir);
      errors = [];
      await this.clear(dir, errors);
    }
    if (errors.length > 0) {
      const more = errors.length === 1 ? "" : ` (and ${errors.length - 1} more)`;
      this.out.problems.push(`${dir} could not be removed: ${errorMessage(errors[0])}${more}`);
    } else if (!this.holdsKept(dir)) this.out.removed.push(dir);
  }

  /**
   * Removes `dir` and all it holds, except what is kept and the folders above
   * that. Every call has settled when it returns, so nothing is still being
   * removed once the sweep is over (`fs.rm` gives no such promise when it fails).
   */
  private async clear(dir: string, errors: unknown[]): Promise<void> {
    const attempt = (done: Promise<unknown>) => done.then(() => undefined, (err: unknown) => void (isGone(err) || errors.push(err)));
    let entries: Dirent[] = [];
    await attempt(readdir(dir, { withFileTypes: true }).then((found) => (entries = found)));
    const rest = entries.map((e) => ({ path: path.join(dir, e.name), folder: e.isDirectory() })).filter((e) => !this.isKept(e.path));
    const files = rest.filter((e) => !e.folder);
    for (let i = 0; i < files.length; i += UNLINKS_AT_ONCE) {
      await Promise.all(files.slice(i, i + UNLINKS_AT_ONCE).map((f) => attempt(unlink(f.path))));
    }
    const stays = this.holdsKept(dir);
    for (const folder of rest) {
      if (!folder.folder) continue;
      const before = errors.length;
      await this.clear(folder.path, errors);
      if (stays && errors.length === before && !this.holdsKept(folder.path)) this.out.removed.push(folder.path);
    }
    // With something left inside, the error that left it there is the one to name.
    if (!stays && errors.length === 0) await attempt(rmdir(dir));
  }

  /** Gives `dir` and every folder below it owner read, write and search permission. What fails shows up in the next `clear`. */
  private async unlock(dir: string): Promise<void> {
    try {
      const stats = await lstat(dir);
      if (!stats.isDirectory()) return;
      if ((stats.mode & constants.S_IRWXU) !== constants.S_IRWXU) await chmod(dir, (stats.mode & 0o7777) | constants.S_IRWXU);
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const child = path.join(dir, entry.name);
        if (entry.isDirectory() && !this.isKept(child)) await this.unlock(child);
      }
    } catch {
      // The second removal names it.
    }
  }
}

/** Whether `p` is a folder to look into. A link is a problem, as it is not followed; nothing there is not. */
async function isFolder(p: string, problems: string[]): Promise<boolean> {
  try {
    const stats = await lstat(p);
    if (stats.isSymbolicLink()) problems.push(`${p} is a symbolic link, which is not followed`);
    return stats.isDirectory();
  } catch (err) {
    if (!isGone(err)) problems.push(`${p} could not be read: ${errorMessage(err)}`);
    return false;
  }
}

/** The real paths `keep` names: each path itself and, for a link, what it points at. A path with nothing there is left out. */
async function realKept(keep: readonly string[]): Promise<string[]> {
  const real = new Set<string>();
  for (const p of keep) {
    const abs = path.resolve(p);
    try {
      await lstat(abs);
    } catch (err) {
      if (isGone(err)) continue;
    }
    real.add(abs);
    await realpath(path.dirname(abs)).then((dir) => real.add(path.join(dir, path.basename(abs))), () => undefined);
    await realpath(abs).then((target) => real.add(target), () => undefined);
  }
  return [...real];
}

async function sweepFolder(folder: string, kept: readonly string[], out: SweepResult): Promise<void> {
  const start = path.resolve(folder);
  if (!(await isFolder(start, out.problems))) return;
  const real = await realpath(start);
  const under = kept.filter((k) => k === real || k.startsWith(real + path.sep)).map((k) => path.join(start, path.relative(real, k)));
  await new Sweep(under, out).walk(start, true);
}

/**
 * Where mur keeps the records of the sessions whose work folder is `workFolder`:
 * `<records root>/<real path of the work folder>`. The records root is one of the
 * folders above `recordsDir`, the records folder of another session. Null when no
 * session ran there.
 */
async function recordsGroup(recordsDir: string, workFolder: string): Promise<string | null> {
  const mirrored = await realpath(workFolder);
  const above: string[] = [];
  // Not `/` itself, under which the mirrored path is the work folder.
  for (let dir = path.dirname(recordsDir); dir !== path.dirname(dir); dir = path.dirname(dir)) above.unshift(dir);
  for (const root of above) {
    const group = path.join(root, mirrored);
    if (await lstat(group).then((stats) => stats.isDirectory(), () => false)) return group;
  }
  return null;
}

/**
 * `tmp/` and `home/` of a session's records folder. Each folder in `children/` is
 * the work folder of a capsule the session delegated to: it is swept, and so are
 * the records of the session that ran in it, which are not below `dir`.
 */
async function sweepRecords(dir: string, kept: readonly string[], out: SweepResult): Promise<void> {
  if (!(await isFolder(dir, out.problems))) return;
  for (const name of SESSION_FOLDERS) await sweepFolder(path.join(dir, name), kept, out);
  const children = path.join(dir, "children");
  if (!(await isFolder(children, out.problems))) return;
  for (const child of await readdir(children, { withFileTypes: true })) {
    if (!child.isDirectory()) continue;
    const workFolder = path.join(children, child.name);
    await sweepFolder(workFolder, kept, out);
    const group = await recordsGroup(dir, workFolder);
    if (group === null) continue;
    for (const session of await readdir(group, { withFileTypes: true })) {
      if (session.isDirectory() && session.name.startsWith(SESSION_PREFIX)) await sweepRecords(path.join(group, session.name), kept, out);
    }
  }
}

/**
 * Removes every folder that holds one of BUILD_OUTPUT_MARKERS below the
 * sessions' `tmp/` and `home/`, below the work folders and in the sessions of the
 * capsules they delegated to, and below the workspace. A starting folder stays,
 * also when it is marked itself. No link is followed. Never rejects.
 */
export async function sweepBuildOutput(input: SweepInput): Promise<SweepResult> {
  const out: SweepResult = { removed: [], problems: [] };
  const guarded = async (what: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (err) {
      if (!isGone(err)) out.problems.push(`${what} could not be cleaned: ${errorMessage(err)}`);
    }
  };
  const kept = await realKept(input.keep);
  for (const { sessionId, recordsDir } of input.sessions) {
    if (recordsDir === null) {
      out.problems.push(`the records folder of session ${sessionId} is not known`);
    } else if (!path.isAbsolute(recordsDir) || path.basename(path.resolve(recordsDir)) !== sessionId) {
      out.problems.push(`${recordsDir} is not the records folder of session ${sessionId}`);
    } else {
      await guarded(recordsDir, () => sweepRecords(path.resolve(recordsDir), kept, out));
    }
  }
  const { workspace } = input;
  if (workspace !== null) {
    // A records folder inside the workspace is still a record.
    const records = await realKept(input.sessions.flatMap((s) => (s.recordsDir === null ? [] : [s.recordsDir])));
    await guarded(workspace, () => sweepFolder(workspace, [...kept, ...records], out));
  }
  return out;
}
