// `nexus transit preset verify`: whether a board's `.nexus/transit/` still holds exactly the
// files `preset install` put there, and, given a package, whether it holds that package as
// an install would render it for this board. Every judgement of a file on disk goes through
// the same `readRegularFile`, `sha256` and `blockingFolder` that `placePackageFiles` uses,
// so `same` is a file a reinstall would refresh or leave unchanged, `changed` one it would
// keep or not place, and `missing` one it would write. One exception: a tracked file git
// ignores that is still as this machine's last install wrote it (its hash in this
// machine's record) is `changed` here when the tracked record holds another machine's
// hash, yet a reinstall refreshes it. Tracked files are judged against the
// tracked record, machine files against this machine's record; a machine file with no
// hash on this machine (a fresh clone) is `missing` when absent and `changed` when present.
// Nothing here writes anything: no
// file, no folder, no temporary folder; the render stays in memory and no preset is loaded.

import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";

import { resolveCredentials } from "./credentials.js";
import { blockingFolder, isBoardOwnPath, readRegularFile, sha256, type InstallRecord, type PackageFile } from "./files.js";
import type { MachineInstallRecord } from "./machine.js";
import type { PresetPackage } from "./manifest.js";
import { selectPackageFiles } from "./conditional.js";
import { machineParameters, packageFileProblems, renderPackageFiles, renderPackageLayout, selectLayout, typedValues } from "./render.js";
import { resolveValues } from "./values.js";
import { autoHostOf, autoParameters, autoValuesFor, isAutoValue, type WorkedOut } from "./auto.js";
import { defaultHostProbe, type HostProbe } from "../resources/host.js";
import { errorMessage } from "../../util.js";

/** The installed files against the record. Every list is sorted by path. */
export interface InstalledFilesCheck {
  /** Recorded files whose bytes still hash to the recorded sha256. */
  same: string[];
  /** Recorded files with other bytes, or a symlink, folder or special file in their place, or a symlink or file in the way of their folder. */
  changed: string[];
  /** Recorded files with nothing at their path. */
  missing: string[];
  /** Every other entry in `.nexus/transit/` that no install wrote and the board does not own (`isBoardOwnPath`), fresh copies included. */
  extra: string[];
  /** The `extra` entries that are `<recorded file>.new`: the fresh copies an install wrote beside a changed file. */
  freshCopies: string[];
}

/** The installed files against a package rendered for this board. Every list is sorted by path. */
export interface PackageCheck {
  /** The package folder, absolute. */
  dir: string;
  name: string;
  version: string | null;
  /** Package files whose bytes on disk equal the render. */
  same: string[];
  /** Package files with other bytes on disk, or a symlink, folder or special file in their place, or a blocked folder. */
  differs: string[];
  /** Package files with nothing at their path. */
  missing: string[];
  /** Recorded files the package no longer holds. */
  notInPackage: string[];
}

/** What `renderForBoard` makes: the package's files as an install would write them for this board, or why it cannot. */
export type BoardRender = { ok: true; files: PackageFile[] } | { ok: false; problems: string[] };

function byPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Whether `rel` is a plain relative path with `/` separators: no empty, `.` or `..` part. */
function plainRel(rel: string): boolean {
  return rel !== "" && !path.isAbsolute(rel) && rel.split("/").every((p) => p !== "" && p !== "." && p !== "..");
}

/** `rel` under `transitDir`, and the folder it sits in. */
function located(transitDir: string, rel: string): { target: string; dir: string } {
  const target = path.join(transitDir, ...rel.split("/"));
  return { target, dir: path.dirname(target) };
}

/** Folders verify never walks into: their contents are the board's or git's or mur's, never an install's. */
function skippedFolder(rel: string, name: string): boolean {
  if (name === ".git" || name === ".murmur") return true;
  if (rel === "board" || rel === "docs" || rel === "operators" || rel === "cards") return true;
  return /^scripts\/crd_[^/]*$/.test(rel);
}

/**
 * Every recorded file of `record` judged against its recorded hash, then every other entry
 * under `transitDir` (a symlink of any kind is one entry, never followed) that is neither
 * recorded nor the board's own as `extra`.
 */
export function checkInstalledFiles(transitDir: string, record: InstallRecord, machine: MachineInstallRecord | null = null): InstalledFilesCheck {
  const out: InstalledFilesCheck = { same: [], changed: [], missing: [], extra: [], freshCopies: [] };
  // Each installed path with the hash it should have; undefined for a machine file this machine has no hash for.
  const expected = new Map<string, string | undefined>(Object.entries(record.files));
  for (const rel of record.machineFiles) if (!expected.has(rel)) expected.set(rel, machine?.files[rel]);
  for (const [rel, hash] of expected) {
    if (!plainRel(rel)) {
      out.changed.push(rel);
      continue;
    }
    const { target, dir } = located(transitDir, rel);
    if (blockingFolder(transitDir, dir) !== null) {
      out.changed.push(rel);
      continue;
    }
    const onDisk = readRegularFile(target);
    if (onDisk === "absent") out.missing.push(rel);
    else if (onDisk !== null && hash !== undefined && sha256(onDisk) === hash) out.same.push(rel);
    else out.changed.push(rel);
  }
  const walk = (abs: string, rel: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const childAbs = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        if (!skippedFolder(childRel, entry.name)) walk(childAbs, childRel);
        continue;
      }
      if (expected.has(childRel)) continue;
      const bytes = childRel === ".gitignore" ? readRegularFile(childAbs) : null;
      if (isBoardOwnPath(childRel, bytes instanceof Buffer ? bytes : null)) continue;
      out.extra.push(childRel);
      if (childRel.endsWith(".new") && expected.has(childRel.slice(0, -4))) out.freshCopies.push(childRel);
    }
  };
  walk(transitDir, "");
  for (const list of [out.same, out.changed, out.missing, out.extra, out.freshCopies]) list.sort(byPath);
  return out;
}

/** A stream that drops what is written to it: `resolveValues` writes only when it asks, and verify never asks. */
function discard(): Writable {
  return new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
}

/**
 * The package's files rendered as `preset install <package> --yes` renders them for this
  * board: each value from `sets`, else the records' (this machine's on top of the tracked
  * one's), else `default_from` (git read in `projectDir`), else `default`, never asked; each
  * credential's variable from the record, else the package's default. Credential values
  * are never read. Only the files `conditional_files` places under those values. A legacy
  * record is compared with the full render, as it was installed; a current one with the
  * preset file's machine placeholders left as written and the machine files fully
  * rendered. In memory: no temporary folder, no preset load.
 */
export async function renderForBoard(
  pkg: PresetPackage,
  record: InstallRecord,
  opts: { sets: ReadonlyMap<string, string>; projectDir: string; machine?: MachineInstallRecord | null; host?: HostProbe | null },
): Promise<BoardRender> {
  const listed = packageFileProblems(pkg);
  if (listed.problems.length > 0) return { ok: false, problems: listed.problems };
  const recorded = { ...record.values, ...(opts.machine?.values ?? {}) };
  const resolution = await resolveValues(pkg.parameters, { sets: opts.sets, recorded, ask: null, out: discard(), projectDir: opts.projectDir });
  if (resolution.problems.length > 0) return { ok: false, problems: resolution.problems };
  const credentials = resolveCredentials(pkg.credentials, { flags: new Map(), recorded: record.credentials });
  if (credentials.problems.length > 0) return { ok: false, problems: credentials.problems };
  const credentialMap = new Map(credentials.credentials.map((c) => [c.name, c.variable]));
  // Each `auto` value as this machine's last install worked it out; one it has none for, as
  // an install here would work it out now.
  const recordedAuto = opts.machine?.auto ?? {};
  const autoNames = autoParameters(pkg, resolution.values);
  let worked: Map<string, WorkedOut>;
  try {
    worked = autoValuesFor(pkg, listed.files, resolution.values.filter((v) => !(isAutoValue(pkg, v) && Object.hasOwn(recordedAuto, v.name))), credentialMap, () => {
      const probe = opts.host === undefined ? defaultHostProbe() : opts.host;
      return probe === null ? null : autoHostOf(probe.read());
    });
  } catch (err) {
    return { ok: false, problems: [errorMessage(err)] };
  }
  for (const name of autoNames) {
    const param = pkg.parameters.find((p) => p.name === name);
    if (!worked.has(name) && param?.auto != null && Object.hasOwn(recordedAuto, name)) {
      worked.set(name, { name, rule: param.auto, value: recordedAuto[name], from: "host" });
    }
  }
  const typed = typedValues(pkg, resolution.values, worked);
  if (record.legacy) {
    const render = renderPackageFiles(listed.files, typed, credentialMap);
    if (render.problems.length > 0) return { ok: false, problems: render.problems };
    return { ok: true, files: selectPackageFiles(pkg, render.files, resolution.values).placed };
  }
  const rendered = renderPackageLayout(listed.files, typed, credentialMap, { presetRel: pkg.preset, machine: new Set([...machineParameters(pkg), ...autoNames]) });
  if (rendered.problems.length > 0) return { ok: false, problems: rendered.problems };
  const { layout } = selectLayout(pkg, rendered, resolution.values);
  return { ok: true, files: [...layout.tracked, ...layout.machine] };
}

/** Every rendered file against its bytes on disk, and every recorded file the render lacks as `notInPackage`. */
export function checkAgainstPackage(transitDir: string, record: InstallRecord, rendered: readonly PackageFile[], pkg: PresetPackage, machine: MachineInstallRecord | null = null): PackageCheck {
  const out: PackageCheck = { dir: pkg.dir, name: pkg.name, version: pkg.version, same: [], differs: [], missing: [], notInPackage: [] };
  for (const f of rendered) {
    const { target, dir } = located(transitDir, f.rel);
    if (blockingFolder(transitDir, dir) !== null) {
      out.differs.push(f.rel);
      continue;
    }
    const onDisk = readRegularFile(target);
    if (onDisk === "absent") out.missing.push(f.rel);
    else if (onDisk !== null && onDisk.equals(f.bytes)) out.same.push(f.rel);
    else out.differs.push(f.rel);
  }
  const held = new Set(rendered.map((f) => f.rel));
  const recorded = new Set([...Object.keys(record.files), ...record.machineFiles, ...Object.keys(machine?.files ?? {})]);
  for (const rel of recorded) if (!held.has(rel)) out.notInPackage.push(rel);
  for (const list of [out.same, out.differs, out.missing, out.notInPackage]) list.sort(byPath);
  return out;
}
