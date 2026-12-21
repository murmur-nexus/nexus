// The files of a package, and placing them in `.nexus/transit/` without ever touching one
// a person changed: `operator init`'s rule (src/transit/operator/files.ts), keyed by path
// relative to `.nexus/transit/`. Two records hold the sha256 of each file as the install
// last wrote it: the tracked `.preset-install.json` for the files a project tracks, the
// machine-local `.preset-install.local.json` for the machine files (those holding a value
// of a `type: path` parameter). A file whose bytes still hash to its recorded sha256 is the
// install's to replace, anything else is the person's and the fresh render goes beside it
// as `<file>.new`. Every write is a temporary file renamed into place. The one deletion is
// an unchanged file a choice now leaves out: a recorded file `conditional_files` leaves out
// under the new values, whose bytes still hash to the record. No folder is removed.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { BOARD_GITIGNORE_TEXT } from "../board/gitignore.js";
import { MACHINE_INSTALL_RECORD, readMachineInstallRecord, stringList, type MachineInstallRecord } from "../preset/machineValues.js";
import { writeAtomically } from "../cards/atomicWrite.js";
import { WORKSPACE_LOCATIONS_FILE } from "../workspace/locations.js";
import { LEARNED_LIMITS_FILE } from "../resources/learned.js";
import type { LeftOutFile } from "./conditional.js";
import { CREDENTIAL_VARIABLE, PACKAGE_FILE } from "./manifest.js";
import type { ParameterValue } from "./values.js";

/** The record of the last install, in `.nexus/transit/`. Read by `nexus transit preset install` and `nexus transit preset verify`. */
export const INSTALL_RECORD = ".preset-install.json";

/** Folders a package never carries at any depth: mur's project stores and git's. */
const SKIPPED_DIRS = new Set([".git", ".murmur"]);

export interface PackageFile {
  /** Relative to the package folder (and to `.nexus/transit/` once placed), `/` separators. */
  rel: string;
  bytes: Buffer;
  executable: boolean;
}

/** Why a package may not hold `rel`: a path the board itself writes; null when it may. */
export function reservedPathProblem(rel: string): string | null {
  if (rel === INSTALL_RECORD || rel === MACHINE_INSTALL_RECORD || rel === ".operator-init.json") return `${rel} is the record a nexus command writes there`;
  if (rel === LEARNED_LIMITS_FILE) return `${rel} is the file of memory limits the board learned`;
  const top = rel.split("/")[0];
  if (top === "board") return `${rel} is under board/, the board's own state`;
  if (top === "docs") return `${rel} is under docs/, where cards' documents land`;
  if (top === "operators") return `${rel} is under operators/, which nexus transit operator init writes`;
  if (/^scripts\/crd_[^/]*\//.test(rel)) return `${rel} is under scripts/crd_*/, the script stages' per-card logs`;
  return null;
}

/**
 * Every file of the package in `dir` except its `package.yaml`, sorted by path; `.git/`
 * and `.murmur/` folders at any depth are left out. A symlink, a special file or a file
 * at one of the board's own paths is a problem.
 */
export function listPackageFiles(dir: string): { files: PackageFile[]; problems: string[] } {
  const files: PackageFile[] = [];
  const problems: string[] = [];
  const walk = (abs: string, rel: string) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const childAbs = path.join(abs, entry.name);
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        problems.push(`${childRel} is a symlink; a package holds only regular files and folders`);
      } else if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(childAbs, childRel);
      } else if (entry.isFile()) {
        if (rel === "" && entry.name === PACKAGE_FILE) continue;
        const reserved = reservedPathProblem(childRel);
        if (reserved !== null) {
          problems.push(`${reserved}; a package may not hold it`);
          continue;
        }
        const st = fs.statSync(childAbs);
        files.push({ rel: childRel, bytes: fs.readFileSync(childAbs), executable: (st.mode & 0o111) !== 0 });
      } else {
        problems.push(`${childRel} is not a regular file or folder`);
      }
    }
  };
  walk(dir, "");
  return { files, problems };
}

export function sha256(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * `.preset-install.json`, tracked: only what is the same on every machine. A legacy record
 * (written before machine values moved to `.preset-install.local.json`) also holds the
 * package folder, the home folder, every value and every file's hash; it is read as before.
 */
export interface InstallRecord {
  presetInstall: 1;
  package: { name: string; version: string | null };
  /** Legacy only: the package folder installed from, absolute; "" in a current record (see `installSource`). */
  source: string;
  /** The preset file, relative to `.nexus/transit/`. */
  preset: string;
  /** Legacy only: the absolute home folder `~` in `values` was expanded against; null in a current record and in older legacy ones. */
  home: string | null;
  /** The project values (every parameter but the machine ones); a legacy record holds the machine values too. */
  values: Record<string, ParameterValue>;
  /** Each credential's variable, by the credential's logical name; a variable name, never a value. */
  credentials: Record<string, string>;
  /** sha256 of each tracked file as the install last wrote it, by path relative to `.nexus/transit/`; a legacy record holds every file. */
  files: Record<string, string>;
  /** The machine parameters (every `type: path` parameter), sorted; empty in a legacy record. */
  machineParameters: string[];
  /** The machine files, relative to `.nexus/transit/`, sorted; their hashes are in the machine record. Empty in a legacy record. */
  machineFiles: string[];
  /** Whether this is a legacy record: no `machineParameters` key. */
  legacy: boolean;
}

/** The record in `transitDir`; null when it is absent, unreadable or malformed. */
export function readInstallRecord(transitDir: string): InstallRecord | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(transitDir, INSTALL_RECORD), "utf8");
  } catch {
    return null;
  }
  return parseInstallRecord(text);
}

/**
 * The record `text` holds; null when it is malformed. A value that is not text, a boolean or
 * a finite number is dropped, and so is a credential variable that is not a valid name.
 */
export function parseInstallRecord(text: string): InstallRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const r = parsed as Record<string, unknown>;
  if (r.presetInstall !== 1) return null;
  const pkg = r.package as Record<string, unknown> | null | undefined;
  if (pkg === null || typeof pkg !== "object" || typeof pkg.name !== "string") return null;
  if (pkg.version !== null && typeof pkg.version !== "string") return null;
  const values: Record<string, ParameterValue> = {};
  if (r.values !== null && typeof r.values === "object" && !Array.isArray(r.values)) {
    for (const [k, v] of Object.entries(r.values)) if (typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) values[k] = v;
  }
  const credentials: Record<string, string> = {};
  if (r.credentials !== null && typeof r.credentials === "object" && !Array.isArray(r.credentials)) {
    for (const [k, v] of Object.entries(r.credentials)) if (typeof v === "string" && CREDENTIAL_VARIABLE.test(v)) credentials[k] = v;
  }
  const files: Record<string, string> = {};
  if (r.files !== null && typeof r.files === "object" && !Array.isArray(r.files)) {
    for (const [k, v] of Object.entries(r.files)) if (typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v)) files[k] = v;
  }
  const machineParameters = stringList(r.machineParameters);
  const machineFiles = stringList(r.machineFiles);
  return {
    presetInstall: 1,
    package: { name: pkg.name, version: pkg.version },
    source: typeof r.source === "string" ? r.source : "",
    preset: typeof r.preset === "string" ? r.preset : "preset.yaml",
    home: typeof r.home === "string" && path.isAbsolute(r.home) ? r.home : null,
    values,
    credentials,
    files,
    machineParameters: machineParameters ?? [],
    machineFiles: machineFiles ?? [],
    legacy: machineParameters === null,
  };
}

/**
 * This machine's record of the install in `transitDir`, when it belongs to the package
 * the tracked record names; null when there is none (a fresh clone) or it is for another package.
 */
export function readMatchingMachineRecord(transitDir: string, tracked: InstallRecord | null): MachineInstallRecord | null {
  const local = readMachineInstallRecord(transitDir);
  if (local === null || tracked === null || local.package.name !== tracked.package.name) return null;
  return local;
}

/**
 * The package folder the install in `transitDir` came from: this machine's record's, else
 * a legacy tracked record's; "" when neither names one.
 */
export function installSource(transitDir: string): string {
  const tracked = readInstallRecord(transitDir);
  const local = readMatchingMachineRecord(transitDir, tracked);
  if (local !== null && local.source !== "") return local.source;
  return tracked?.source ?? "";
}

export type PlaceOutcome =
  | { rel: string; action: "wrote" | "unchanged" | "refreshed" }
  | { rel: string; action: "kept"; alongside: string; recorded: boolean }
  /**
   * A recorded path this install does not place. Plain: the package no longer holds it. With
   * `when` and `why`: `conditional_files` leaves it out (`when`, its condition) and it is not
   * as the last install wrote it (`why`), so it stays on disk.
   */
  | { rel: string; action: "left"; when?: string; why?: string }
  /** A recorded path `conditional_files` leaves out (`when`, its condition): deleted (`fromDisk`), or already gone. Dropped from the record. */
  | { rel: string; action: "removed"; when: string; fromDisk: boolean }
  | { rel: string; action: "blocked"; why: string };

/**
 * The bytes at `file` when it is a regular file (never through a symlink) that can be read;
 * "absent" when nothing is there; else null (a symlink, a folder, a special file, or one
 * that does not read). Install and verify judge a file on disk by this alone.
 */
export function readRegularFile(file: string): Buffer | null | "absent" {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    return null;
  }
  if (!st.isFile()) return null;
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

/**
 * The first path between `root` (exclusive) and `dir` that is a symlink or not a folder;
 * null when none is. An absent part does not block, and nothing below it can. Makes nothing.
 */
export function blockingFolder(root: string, dir: string): string | null {
  const rel = path.relative(root, dir);
  let at = root;
  for (const part of rel === "" ? [] : rel.split(path.sep)) {
    at = path.join(at, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(at);
    } catch {
      return null;
    }
    if (!st.isDirectory()) return at;
  }
  return null;
}

/** `blockingFolder`, then the absent folders between `root` and `dir` made. */
function prepareFolder(root: string, dir: string): string | null {
  const blocker = blockingFolder(root, dir);
  if (blocker !== null) return blocker;
  fs.mkdirSync(dir, { recursive: true });
  return null;
}

/** Basenames of the manifests nexus writes beside a capsule's own (src/manifestOverlay.ts). */
const OVERLAY_MANIFEST = /^(?:murmur\.nexus-launch\.yaml|murmur\.nexus-chat\.yaml|.*\.nexus-model-[0-9a-f]+\.yaml)$/;

/**
 * Whether `rel` (relative to `.nexus/transit/`) is a path the board or nexus itself writes,
 * never one an install wrote: the reserved paths (`reservedPathProblem`), anything under a
 * `.git` or `.murmur` folder, `cards/`, `workspace-locations.json`, the launch, chat and
 * model manifests beside a capsule's own at any depth, and a top-level `.gitignore` whose
 * bytes are exactly the one the board writes.
 */
export function isBoardOwnPath(rel: string, bytes: Buffer | null): boolean {
  if (reservedPathProblem(rel) !== null) return true;
  const parts = rel.split("/");
  if (parts.some((p) => SKIPPED_DIRS.has(p))) return true;
  if (parts[0] === "cards" && parts.length > 1) return true;
  if (rel === "cards" || rel === path.basename(WORKSPACE_LOCATIONS_FILE)) return true;
  if (OVERLAY_MANIFEST.test(parts[parts.length - 1])) return true;
  if (rel === ".gitignore") return bytes !== null && bytes.equals(Buffer.from(BOARD_GITIGNORE_TEXT));
  return false;
}

function setExecutable(file: string): void {
  const mode = fs.statSync(file).mode & 0o7777;
  fs.chmodSync(file, mode | ((mode & 0o444) >> 2));
}

/**
 * Places one file; `recorded` is the hash the previous records hold for it, and `local` the
 * hash this machine's record holds for a tracked file git ignores (else undefined). Bytes
 * matching either hash are refreshed. Its new recorded hash, if any, goes in `next`.
 */
function placeOne(transitDir: string, f: PackageFile, recorded: string | undefined, local: string | undefined, hadRecord: boolean, next: Record<string, string>): PlaceOutcome {
  const target = path.join(transitDir, ...f.rel.split("/"));
  const dir = path.dirname(target);
  const name = path.basename(target);
  const blocker = prepareFolder(transitDir, dir);
  if (blocker !== null) {
    if (recorded !== undefined) next[f.rel] = recorded;
    return { rel: f.rel, action: "blocked", why: `${path.relative(transitDir, blocker)} is a symlink or not a folder` };
  }
  const onDisk = readRegularFile(target);
  if (onDisk === "absent") {
    writeAtomically(dir, name, f.bytes);
    if (f.executable) setExecutable(target);
    next[f.rel] = sha256(f.bytes);
    return { rel: f.rel, action: "wrote" };
  }
  if (onDisk !== null && onDisk.equals(f.bytes)) {
    if (f.executable && (fs.statSync(target).mode & 0o111) === 0) setExecutable(target);
    next[f.rel] = sha256(f.bytes);
    return { rel: f.rel, action: "unchanged" };
  }
  if (onDisk !== null && [recorded, local].includes(sha256(onDisk))) {
    writeAtomically(dir, name, f.bytes);
    if (f.executable) setExecutable(target);
    next[f.rel] = sha256(f.bytes);
    return { rel: f.rel, action: "refreshed" };
  }
  writeAtomically(dir, `${name}.new`, f.bytes);
  if (f.executable) setExecutable(`${target}.new`);
  if (recorded !== undefined) next[f.rel] = recorded;
  return { rel: f.rel, action: "kept", alongside: `${f.rel}.new`, recorded: hadRecord };
}

/** What the tracked record holds besides its hashes and the machine file list. */
export interface TrackedRecordFields {
  package: { name: string; version: string | null };
  preset: string;
  /** The project values: every parameter but the machine ones. */
  values: Record<string, ParameterValue>;
  credentials: Record<string, string>;
  /** The machine parameters; sorted when written. */
  machineParameters: readonly string[];
}

/** What the machine record holds besides its hashes. */
export interface MachineRecordFields {
  source: string;
  home: string | null;
  /** The machine parameters' values. */
  values: Record<string, ParameterValue>;
  /** Each `auto` value as worked out on this machine, by name; written only when there is one. */
  auto?: Record<string, number>;
}

/**
  * Places the tracked and the machine files in `transitDir` (made when absent), then writes
  * the machine record and, last, the tracked record. Per file: absent → wrote; the same
  * bytes → unchanged; bytes whose hash the previous records hold (a machine file's in the
  * machine record, else in the tracked one; a tracked file's in the tracked one) →
  * refreshed; anything else → kept, the fresh bytes written to `<file>.new`. A tracked file
  * git ignores (`ignored`, from `ignoredByGit`) is also refreshed when its bytes match the
  * hash the machine record holds for it, and that record gets its new hash (its earlier one
  * when kept or blocked): git does not carry such a file, so the tracked record's hash may
  * come from another machine's install while the file is still this machine's. A path either
  * previous record holds (or the tracked one lists as a machine file) that neither list
  * places is dropped from the records: when `leftOut` names it (the package holds it,
  * `conditional_files` leaves it out) and it is a regular file, reached through folders
  * alone, whose sha256 is one recorded for it (the machine record's or the tracked one's),
  * it is deleted (`removed`); absent, it is `removed` with `fromDisk: false`;
  * anything else is `left` with why, still on disk. A path `leftOut` does not name is
  * `left`, still on disk. A kept file keeps its earlier recorded hash, or none. Deletes no
  * folder, no `.new` copy and no unrecorded file.
  */
export function placePackageFiles(
  transitDir: string,
  layout: { tracked: readonly PackageFile[]; machine: readonly PackageFile[] },
  tracked: TrackedRecordFields,
  machine: MachineRecordFields,
  previous: { tracked: InstallRecord | null; machine: MachineInstallRecord | null },
  leftOut: readonly LeftOutFile[] = [],
  ignored: ReadonlySet<string> = new Set(),
): PlaceOutcome[] {
  fs.mkdirSync(transitDir, { recursive: true });
  const before = previous.tracked?.files ?? {};
  const beforeMachine = previous.machine?.files ?? {};
  const hadRecord = previous.tracked !== null;
  const nextTracked: Record<string, string> = {};
  const nextMachine: Record<string, string> = {};
  const outcomes: PlaceOutcome[] = [];
  for (const f of layout.tracked) {
    const local = ignored.has(f.rel) ? beforeMachine[f.rel] : undefined;
    const o = placeOne(transitDir, f, before[f.rel], local, hadRecord, nextTracked);
    outcomes.push(o);
    if (!ignored.has(f.rel)) continue;
    const hash = o.action === "kept" || o.action === "blocked" ? local : nextTracked[f.rel];
    if (hash !== undefined) nextMachine[f.rel] = hash;
  }
  for (const f of layout.machine) outcomes.push(placeOne(transitDir, f, beforeMachine[f.rel] ?? before[f.rel], undefined, hadRecord, nextMachine));
  const placed = new Set([...layout.tracked, ...layout.machine].map((f) => f.rel));
  const earlier = [...new Set([...Object.keys(before), ...Object.keys(beforeMachine), ...(previous.tracked?.machineFiles ?? [])])].sort();
  const conditional = new Map(leftOut.map((l) => [l.rel, l.when]));
  for (const rel of earlier) {
    if (placed.has(rel)) continue;
    const when = conditional.get(rel);
    if (when === undefined) outcomes.push({ rel, action: "left" });
    else outcomes.push(removeLeftOut(transitDir, rel, [beforeMachine[rel], before[rel]].filter((h) => h !== undefined), when));
  }
  const local: MachineInstallRecord = {
    presetInstallLocal: 1,
    package: tracked.package,
    source: machine.source,
    home: machine.home,
    values: machine.values,
    ...(machine.auto !== undefined && Object.keys(machine.auto).length > 0 ? { auto: machine.auto } : {}),
    files: nextMachine,
  };
  writeAtomically(transitDir, MACHINE_INSTALL_RECORD, `${JSON.stringify(local)}\n`);
  const record = {
    presetInstall: 1,
    package: tracked.package,
    preset: tracked.preset,
    values: tracked.values,
    credentials: tracked.credentials,
    files: nextTracked,
    machineParameters: [...tracked.machineParameters].sort(),
    machineFiles: layout.machine.map((f) => f.rel).sort(),
  };
  writeAtomically(transitDir, INSTALL_RECORD, `${JSON.stringify(record)}\n`);
  return outcomes;
}

/** Why a machine file the tracked record lists, with no hash on this machine, stays on disk. */
const NOT_RECORDED_HERE = "no install on this machine wrote it";

/** A recorded file `conditional_files` now leaves out: deleted when it matches one of its recorded `hashes`, else left. */
function removeLeftOut(transitDir: string, rel: string, hashes: readonly string[], when: string): PlaceOutcome {
  const target = path.join(transitDir, ...rel.split("/"));
  const blocker = blockingFolder(transitDir, path.dirname(target));
  if (blocker !== null) return { rel, action: "left", when, why: `${path.relative(transitDir, blocker)} is a symlink or not a folder` };
  const onDisk = readRegularFile(target);
  if (onDisk === "absent") return { rel, action: "removed", when, fromDisk: false };
  if (onDisk === null) return { rel, action: "left", when, why: "it is not a regular file" };
  if (hashes.length === 0) return { rel, action: "left", when, why: NOT_RECORDED_HERE };
  if (!hashes.includes(sha256(onDisk))) return { rel, action: "left", when, why: "changed since the last install" };
  fs.unlinkSync(target);
  return { rel, action: "removed", when, fromDisk: true };
}

/** The line printed for one outcome, under `files`. */
export function formatPlaceOutcome(o: PlaceOutcome): string {
  switch (o.action) {
    case "wrote":
    case "unchanged":
    case "refreshed":
      return `${o.action.padEnd(9)} ${o.rel}`;
    case "kept":
      return `kept      ${o.rel} (${o.recorded ? "changed since the last install" : "differs from the package"}); the fresh copy is ${o.alongside} — compare with diff`;
    case "left":
      if (o.when !== undefined) {
        const why = o.why === NOT_RECORDED_HERE ? NOT_RECORDED_HERE : "changed since the last install";
        return `left      ${o.rel} (placed only when ${o.when}; ${why}, so it stays on disk, no longer recorded)`;
      }
      return `left      ${o.rel} (no longer in the package; still on disk, no longer recorded)`;
    case "removed":
      return o.fromDisk
        ? `removed   ${o.rel} (placed only when ${o.when}; deleted: it was as the last install wrote it)`
        : `removed   ${o.rel} (placed only when ${o.when}; already gone from disk, no longer recorded)`;
    case "blocked":
      return `blocked   ${o.rel}: not placed: ${o.why}`;
  }
}
