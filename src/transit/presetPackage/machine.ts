// Machine values and machine files. A value of a `type: path` parameter (a machine
// parameter) belongs to one machine: the tracked preset file keeps its placeholder, every
// other file holding one is a machine file, and `.preset-install.local.json` keeps the
// values, the package folder, the machine files' hashes and the hash of each placed file
// git ignores (`ignoredByGit`), which the committed record cannot vouch for on this
// machine because git does not carry the file itself. Install keeps the machine
// files and that record out of git through the repository's own exclude file
// (`.git/info/exclude`), never a tracked `.gitignore`, and never runs `git rm` itself.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { writeAtomically } from "../cards/atomicWrite.js";
import { boardFileExcludeLine, planBoardFileExclude } from "../workspace/boardFiles.js";
import { MACHINE_INSTALL_RECORD } from "../preset/machineValues.js";
import { LEARNED_LIMITS_FILE } from "../resources/learned.js";

export {
  fillPresetMachineValues,
  MACHINE_INSTALL_RECORD,
  missingMachineValuesMessage,
  readMachineInstallRecord,
  type MachineFill,
  type MachineInstallRecord,
} from "../preset/machineValues.js";

/** Paths under `.nexus/transit/` nexus or mur write at any depth on one machine: excluded with the machine files. */
export const MACHINE_GLOBS = ["**/.murmur/", "**/murmur.nexus-launch.yaml", "**/murmur.nexus-chat.yaml", "**/*.nexus-model-*.yaml"] as const;

/** What `excludeMachineFiles` did. */
export interface MachineExclude {
  /** `repo`: the project is in a git work tree; `not-a-repo`: it is not; `failed`: git or the exclude file failed (see `warning`). */
  git: "repo" | "not-a-repo" | "failed";
  /** The exclude file, absolute; null when git did not say. */
  excludeFile: string | null;
  /** Every line install wants there, in order. */
  lines: string[];
  /** The lines this run added. */
  excluded: string[];
  /** The machine paths git already tracks, relative to the project, sorted: each needs `git rm --cached` once. */
  tracked: string[];
  /** Why nothing (or not everything) was done, when `git` is `failed`. */
  warning: string | null;
}

type GitRun = { ok: true; out: string } | { ok: false; notRepo: boolean; why: string };

/** Runs git in `dir`, with `input` on its stdin when given. Never throws. */
function git(dir: string, args: readonly string[], input?: string): GitRun {
  try {
    return { ok: true, out: execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], timeout: 10_000, input }) };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string | Buffer };
    const stderr = e.stderr === undefined ? "" : String(e.stderr);
    const why = stderr.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? e.message;
    return { ok: false, notRepo: /not a git repository/i.test(stderr), why };
  }
}

/**
 * Which of `rels` (relative to `.nexus/transit/` in `projectDir`) git ignores. A file git
 * tracks is never one, even when an ignore pattern matches it: `check-ignore` without
 * `--no-index` leaves tracked files out. No repository, or a git that fails or times out,
 * gives an empty set, which leaves every file judged as before. `-z` works only with
 * `--stdin`, and `check-ignore` exits 1 when it ignores none of them, which is an empty set
 * too.
 */
export function ignoredByGit(projectDir: string, rels: readonly string[]): Set<string> {
  if (rels.length === 0) return new Set();
  const prefix = ".nexus/transit/";
  const run = git(projectDir, ["check-ignore", "-z", "--stdin"], rels.map((r) => `${prefix}${r}\0`).join(""));
  return new Set(run.ok ? run.out.split("\0").filter((p) => p !== "").map((p) => p.slice(prefix.length)) : []);
}

/** The paths, relative to `.nexus/transit/`, that never belong in git: the machine record and each machine file. */
export function machineOnlyPaths(machineFiles: readonly string[]): string[] {
  return [MACHINE_INSTALL_RECORD, ...machineFiles];
}

/**
 * The exclude entries under `.nexus/transit/`: the machine paths, each machine file's
 * `<file>.new` fresh copy, `MACHINE_GLOBS`, then the board's learned memory limits
 * (`LEARNED_LIMITS_FILE`), which a daemon writes as it runs.
 */
export function machineExcludeEntries(machineFiles: readonly string[]): string[] {
  return [...machineOnlyPaths(machineFiles), ...machineFiles.map((f) => `${f}.new`), ...MACHINE_GLOBS, LEARNED_LIMITS_FILE];
}

/**
 * Adds to the repository's exclude file (`git rev-parse --git-path info/exclude`) one line
 * per `machineExcludeEntries` entry, `/<prefix>.nexus/transit/<entry>`, each only when it
 * is not already there (a machine file's `.new` fresh copy holds this machine's paths too); then asks git which machine paths it already
 * tracks. Never throws and never fails the install: a project outside git, a git error, or
 * an exclude file that is a symlink or cannot be written comes back as `git` and `warning`.
 */
export function excludeMachineFiles(projectDir: string, machineFiles: readonly string[]): MachineExclude {
  const out: MachineExclude = { git: "failed", excludeFile: null, lines: [], excluded: [], tracked: [], warning: null };
  const prefixRun = git(projectDir, ["rev-parse", "--show-prefix"]);
  if (!prefixRun.ok) {
    if (prefixRun.notRepo) out.git = "not-a-repo";
    else out.warning = `git rev-parse --show-prefix failed: ${prefixRun.why}`;
    return out;
  }
  const prefix = prefixRun.out.trim();
  const tos = machineExcludeEntries(machineFiles).map((p) => `${prefix}.nexus/transit/${p}`);
  out.lines = tos.map(boardFileExcludeLine);
  const pathRun = git(projectDir, ["rev-parse", "--git-path", "info/exclude"]);
  if (!pathRun.ok || pathRun.out.trim() === "") {
    out.warning = `git rev-parse --git-path info/exclude failed: ${pathRun.ok ? "it printed nothing" : pathRun.why}`;
    return out;
  }
  const excludeFile = path.resolve(projectDir, pathRun.out.trim());
  out.excludeFile = excludeFile;
  let existing: Buffer | null = null;
  try {
    const st = fs.lstatSync(excludeFile);
    if (st.isSymbolicLink()) {
      out.warning = `${excludeFile} is a symlink; nexus writes no exclude line through one`;
      return out;
    }
    if (!st.isFile()) {
      out.warning = `${excludeFile} is not a regular file`;
      return out;
    }
    existing = fs.readFileSync(excludeFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      out.warning = `${excludeFile} does not read: ${(err as Error).message}`;
      return out;
    }
  }
  const next = planBoardFileExclude(existing, tos);
  if (next !== null) {
    const dir = path.dirname(excludeFile);
    try {
      const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (dirStat !== undefined && !dirStat.isDirectory()) throw new Error(`${dir} is a symlink or not a folder`);
      fs.mkdirSync(dir, { recursive: true });
      writeAtomically(dir, path.basename(excludeFile), next);
    } catch (err) {
      out.warning = `${excludeFile} could not be written: ${(err as Error).message}`;
      return out;
    }
    const had = new Set((existing?.toString("utf8") ?? "").split("\n").map((l) => l.replace(/\r$/, "")));
    out.excluded = out.lines.filter((l, i) => !had.has(l) && out.lines.indexOf(l) === i);
  }
  out.git = "repo";
  const ls = git(projectDir, ["ls-files", "-z", "--", ...machineOnlyPaths(machineFiles).map((p) => `.nexus/transit/${p}`)]);
  if (!ls.ok) {
    out.git = "failed";
    out.warning = `git ls-files failed: ${ls.why}`;
    return out;
  }
  out.tracked = ls.out.split("\0").filter((p) => p !== "").sort();
  return out;
}

/** The `left to do` lines for machine paths git already tracks: the `git rm --cached` to run once, then the commit. */
export function untrackLines(projectDir: string, tracked: readonly string[], packageName: string): string[] {
  if (tracked.length === 0) return [];
  const quoted = tracked.map((p) => (/^[A-Za-z0-9_./@%+=:,-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`));
  return [
    `git -C ${projectDir} rm --cached -- ${quoted.join(" ")}`,
    `then commit; each other clone runs nexus transit preset install ${packageName} --project <dir> after pulling`,
  ];
}
