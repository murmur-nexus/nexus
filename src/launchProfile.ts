import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The filesystem reach nexus grants a local launch, plus whether the host can
// actually enforce it at the kernel level. Two exact paths only — the working
// directory and its worktree sibling — never anything wider, regardless of what
// a manifest declares (see manifestOverlay.ts).
export interface LaunchProfile {
  workdir: string;
  filesystemAllow: [string, string];
  kernelEnforced: boolean;
  enforcementNote: string;
  sealed: boolean;
}

// The convention already in live use in this environment: a worktree sibling
// directory named "<repo-name>-worktrees" beside "<repo-name>".
export function worktreeSiblingPath(workdir: string): string {
  return path.join(path.dirname(workdir), path.basename(workdir) + "-worktrees");
}

// Never phrase the false cases as if protection is active: a scope that is only
// convention (no kernel behind it) must say so plainly, because a user acts on
// what this says.
export function detectKernelEnforcement(
  platform: NodeJS.Platform,
  release: string,
): { kernelEnforced: boolean; enforcementNote: string } {
  if (platform === "linux") {
    const match = release.match(/^(\d+)\.(\d+)/);
    if (match) {
      const major = Number(match[1]);
      const minor = Number(match[2]);
      if (major > 5 || (major === 5 && minor >= 13)) {
        return {
          kernelEnforced: true,
          enforcementNote: "kernel-enforced via Landlock (Linux 5.13+)",
        };
      }
    }
    return {
      kernelEnforced: false,
      enforcementNote:
        "this host's Linux kernel is older than 5.13 and has no Landlock support — scope is by convention only, not kernel-enforced",
    };
  }
  return {
    kernelEnforced: false,
    enforcementNote:
      "this platform has no kernel filesystem-enforcement equivalent — scope is by convention only, not kernel-enforced",
  };
}

export function buildLaunchProfile(
  workdir: string,
  opts: { sealed: boolean; platform?: NodeJS.Platform; release?: string },
): LaunchProfile {
  const platform = opts.platform ?? process.platform;
  const release = opts.release ?? os.release();
  const { kernelEnforced, enforcementNote } = detectKernelEnforcement(platform, release);
  return {
    workdir,
    filesystemAllow: [workdir, worktreeSiblingPath(workdir)],
    kernelEnforced,
    enforcementNote,
    sealed: opts.sealed,
  };
}

// Where Claude Code keeps its conversations: "<HOME>/.claude/projects/<slugged working
// directory>/<session-id>.jsonl", and resuming a session is that file still being there.
const HARNESS_PROJECTS_DIR = path.join(".claude", "projects");

/** Claude Code's directory name for a working directory under `.claude/projects`. */
export function harnessProjectSlug(dir: string): string {
  return dir.replace(/[^a-zA-Z0-9]/g, "-");
}

type HarnessAdoption =
  | { kind: "linked"; dir: string }
  | { kind: "already"; dir: string }
  | { kind: "missing"; looked: string[] }
  | { kind: "failed"; reason: string };

/**
 * Makes the harness conversations of earlier runs reachable from a nexus launch in
 * `launchRoot`. A bare `mur run` in a project folder works in its own work folder,
 * "<dir>/workdir/<session-id>/", and Claude Code files a conversation by its working
 * folder, so that run's transcript sits under "<realHome>/.claude/projects/<slug of
 * the work folder>". A nexus launch runs the harness in `launchRoot`, and Claude Code
 * looks only in "<realHome>/.claude/projects/<harnessProjectSlug(launchRoot)>"; without
 * the run's files there murmur fails the first turn E-RUN-036.
 *
 * Each entry of each run folder's slug directory (the folder's slug, then its
 * realpath's) is symlinked into the launch root's slug directory, and into its
 * realpath's when that differs. Only symlinks are added there, and the directory is
 * made when it is not there yet: an entry already present is never replaced or
 * removed, the earlier run folder wins a shared name, and nothing in the store is
 * copied, moved or removed, so later turns land in the real transcript through the
 * link. A slug Claude Code shortened with a hash matches no source and is reported
 * missing rather than guessed.
 */
export function adoptHarnessRuns(
  launchRoot: string,
  runFolders: readonly string[],
  realHome: string = os.homedir(),
): HarnessAdoption {
  const realProjects = path.join(realHome, HARNESS_PROJECTS_DIR);
  const looked: string[] = [];
  for (const folder of runFolders) {
    looked.push(path.join(realProjects, harnessProjectSlug(folder)));
    try {
      looked.push(path.join(realProjects, harnessProjectSlug(fs.realpathSync(folder))));
    } catch {
      // A run folder that is gone has only the slug it was filed under.
    }
  }
  const candidates = [...new Set(looked)];
  const sources = candidates.filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
  if (sources.length === 0) return { kind: "missing", looked: candidates };

  try {
    const slugs = [...new Set([harnessProjectSlug(launchRoot), harnessProjectSlug(fs.realpathSync(launchRoot))])];
    const targets = slugs.map((slug) => path.join(realProjects, slug));
    // Every target is checked before anything is written, so a refused one leaves
    // the others as they were too.
    for (const target of targets) {
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      if (stat.isSymbolicLink()) {
        return { kind: "failed", reason: `${target} is a link to ${fs.readlinkSync(target)}, not a directory` };
      }
      if (!stat.isDirectory()) return { kind: "failed", reason: `${target} is not a directory` };
    }
    let linked = false;
    for (const target of targets) {
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      for (const source of sources) {
        for (const name of fs.readdirSync(source)) {
          const entry = path.join(target, name);
          if (lstatOrNull(entry) !== null) continue;
          fs.symlinkSync(path.join(source, name), entry);
          linked = true;
        }
      }
    }
    return { kind: linked ? "linked" : "already", dir: sources[0] };
  } catch (err) {
    return { kind: "failed", reason: (err as Error).message };
  }
}

function lstatOrNull(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}
