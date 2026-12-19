import fs from "node:fs";
import path from "node:path";

// Records which paths exist under a few roots of a directory, so a run that may
// add files there can remove exactly what it added and report what it could not.
//
// Only metadata is recorded — directory or not, and for anything else its lstat
// size and mtime — never file contents, so a root holding large payloads costs a
// walk, not a read. A symlink is followed only at a root or at one of the extra
// paths the caller names; everywhere below them it is recorded as itself and
// never descended through.

type Entry = { readonly dir: true } | { readonly dir: false; readonly size: number; readonly mtimeMs: number };

interface DirSnapshot {
  readonly dir: string;
  readonly roots: readonly string[];
  /** Absolute paths at which a symlink is followed. */
  readonly followed: ReadonlySet<string>;
  readonly entries: ReadonlyMap<string, Entry>;
}

export interface RollbackReport {
  /** Paths this run added that could not be removed, with the errno code (or message) that stopped each. */
  readonly notRemoved: readonly { readonly path: string; readonly error: string }[];
  /** Paths that existed before the run and that it changed or deleted; rollback leaves them as they are. */
  readonly changed: readonly string[];
}

interface SnapshotOptions {
  /** Paths below a root, relative to `dir`, at which a symlink is followed too. */
  readonly followLinks?: readonly string[];
}

function statAt(p: string, follow: boolean): fs.Stats | undefined {
  if (follow) {
    try {
      return fs.statSync(p);
    } catch {
      // A dangling link is still a path; fall through and record the link itself.
    }
  }
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
}

function walk(dir: string, roots: readonly string[], follow: (p: string) => boolean): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  const visit = (p: string): void => {
    const st = statAt(p, follow(p));
    if (!st) return;
    if (!st.isDirectory()) {
      entries.set(p, { dir: false, size: st.size, mtimeMs: st.mtimeMs });
      return;
    }
    entries.set(p, { dir: true });
    let names: string[];
    try {
      names = fs.readdirSync(p);
    } catch {
      return;
    }
    for (const name of names) visit(path.join(p, name));
  };
  for (const root of roots) visit(path.join(dir, root));
  return entries;
}

/** Every path under each of `roots` in `dir`, and the root itself; a root that does not exist is recorded as absent. */
export function snapshotPaths(dir: string, roots: readonly string[], options: SnapshotOptions = {}): DirSnapshot {
  const followed = new Set([...roots, ...(options.followLinks ?? [])].map((r) => path.join(dir, r)));
  return { dir, roots, followed, entries: walk(dir, roots, (p) => followed.has(p)) };
}

function depth(p: string): number {
  return p.split(path.sep).length;
}

/**
 * Removes every path under the snapshot's roots that was not there when it was
 * taken, deepest first and one entry at a time — never recursively — and reports
 * what it could not remove and which earlier paths were changed or deleted since.
 * A path that was there before is never touched.
 */
export function removeAddedSince(snapshot: DirSnapshot): RollbackReport {
  const { entries: before } = snapshot;
  // A link this run put at a followed path is removed as a link, not walked through.
  const now = walk(snapshot.dir, snapshot.roots, (p) => snapshot.followed.has(p) && before.get(p)?.dir === true);

  const changed: string[] = [];
  for (const [p, was] of before) {
    const is = now.get(p);
    if (was.dir) {
      if (!is?.dir) changed.push(p);
    } else if (!is || is.dir || is.size !== was.size || is.mtimeMs !== was.mtimeMs) {
      changed.push(p);
    }
  }

  const added = [...now.keys()].filter((p) => !before.has(p)).sort((a, b) => depth(b) - depth(a));
  const notRemoved: { path: string; error: string }[] = [];
  for (const p of added) {
    const entry = now.get(p)!;
    if (entry.dir && notRemoved.some((n) => n.path.startsWith(p + path.sep))) continue;
    try {
      if (entry.dir) fs.rmdirSync(p);
      else fs.unlinkSync(p);
    } catch (err) {
      notRemoved.push({ path: p, error: (err as NodeJS.ErrnoException).code ?? (err as Error).message });
    }
  }

  notRemoved.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  changed.sort();
  return { notRemoved, changed };
}
