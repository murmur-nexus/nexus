// Which `--set` changes an installed capsule's memory and CPU limits. The installed manifest
// holds plain numbers; the package's own copy of the file still names the parameter behind
// each. Reads files only: `nexus transit capacity` prints the answer and installs nothing.

import fs from "node:fs";
import path from "node:path";

import { resourcesOf } from "../resources/index.js";
import { installSource, readInstallRecord, readMatchingMachineRecord, readRegularFile, sha256, type InstallRecord } from "./files.js";
import type { PackageParameter, PresetPackage } from "./manifest.js";
import { readPackageSource } from "./readSource.js";
import { compareVersions } from "./version.js";
import { isAuto } from "./auto.js";

/**
 * How one limit is changed: with a package parameter, or by hand because of `why`. `auto`
 * is whether the board's tracked record holds `auto` for that parameter: the host sizes it,
 * and nothing needs setting.
 */
export type LimitParameter = { kind: "set"; parameter: PackageParameter; auto: boolean } | { kind: "edit"; why: string };

export interface LimitSource {
  /** The package folder `preset install` takes, absolute; null when no install can apply a value. */
  source: string | null;
  /** Set when installing from `source` also upgrades the board. */
  upgrade: { from: string; to: string } | null;
  /** The parameters behind one installed manifest's two limits. */
  of(manifestFile: string): { memory: LimitParameter; cpu: LimitParameter };
}

const NOT_HELD = "the package does not hold this manifest";
const CHANGED = "this manifest was changed by hand, and an install keeps it";
const NO_SETTING = "the package has no setting for it";

/** A value that is exactly one parameter's placeholder, as `renderFile` reads it. */
const WHOLE_PLACEHOLDER = /^\{\{\s*param\.([^{}]*?)\s*\}\}$/;

/** The package `source` names when it is the recorded one, with a `package.yaml`; null for anything else, one that does not read included. */
function packageNamed(name: string, source: string, opts: Parameters<typeof readPackageSource>[1]): PresetPackage | null {
  try {
    const read = readPackageSource(source, opts);
    return read.ok && read.pkg.hasManifest && read.pkg.name === name ? read.pkg : null;
  } catch {
    return null;
  }
}

/** The folder the board was installed from, else the library's package of the recorded name. */
function findPackage(transitDir: string, name: string, library: string | null): PresetPackage | null {
  const source = installSource(transitDir);
  const installed = source === "" ? null : packageNamed(name, source, { cwd: transitDir, library: null });
  return installed ?? packageNamed(name, name, { cwd: transitDir, library, libraryOnly: true });
}

/** `manifestFile` relative to `transitDir` with `/` separators, both by their real paths; null when it is outside or either does not resolve. */
function relativeInside(transitDir: string, manifestFile: string): string | null {
  try {
    const rel = path.relative(fs.realpathSync(transitDir), fs.realpathSync(manifestFile));
    if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join("/");
  } catch {
    return null;
  }
}

function both(limit: LimitParameter): { memory: LimitParameter; cpu: LimitParameter } {
  return { memory: limit, cpu: limit };
}

/**
 * What applies a limit on the board in `transitDir`, from its install record and the package
 * it names: the folder it was installed from, else the one in `library`. Never throws.
 */
export function limitSource(transitDir: string, opts: { library: string | null }): LimitSource {
  const edit = (why: string): LimitSource => ({ source: null, upgrade: null, of: () => both({ kind: "edit", why }) });
  const record = readInstallRecord(transitDir);
  if (record === null) return edit("this preset was not installed from a package");
  const { name, version: installed } = record.package;
  const pkg = findPackage(transitDir, name, opts.library);
  if (pkg === null) return edit(`the package ${name} it was installed from cannot be read here`);
  const newer = compare(pkg.version, installed);
  if (newer < 0) return edit(`the package at ${pkg.dir} is ${pkg.version}, older than the installed ${installed}`);
  return {
    source: pkg.dir,
    upgrade: newer > 0 ? { from: installed!, to: pkg.version! } : null,
    of: (manifestFile) => parametersOf(manifestFile, transitDir, record, pkg),
  };
}

/** `compareVersions`, with a side that has no version, or not a comparable one, taken as the same. */
function compare(a: string | null, b: string | null): number {
  if (a === null || b === null) return 0;
  try {
    return compareVersions(a, b);
  } catch {
    return 0;
  }
}

function parametersOf(manifestFile: string, transitDir: string, record: InstallRecord, pkg: PresetPackage): { memory: LimitParameter; cpu: LimitParameter } {
  const rel = relativeInside(transitDir, manifestFile);
  if (rel === null) return both({ kind: "edit", why: NOT_HELD });
  const tracked = Object.hasOwn(record.files, rel) ? record.files[rel] : undefined;
  if (tracked === undefined && !record.machineFiles.includes(rel)) return both({ kind: "edit", why: NOT_HELD });
  const packaged = path.join(pkg.dir, ...rel.split("/"));
  if (!(readRegularFile(packaged) instanceof Buffer)) return both({ kind: "edit", why: NOT_HELD });
  // A machine file with no hash on this machine is one an install here keeps, as `preset verify` judges it.
  const recorded = tracked ?? readMatchingMachineRecord(transitDir, record)?.files[rel];
  const onDisk = readRegularFile(path.join(transitDir, ...rel.split("/")));
  if (!(onDisk instanceof Buffer) || sha256(onDisk) !== recorded) return both({ kind: "edit", why: CHANGED });
  const resources = resourcesOf(packaged) ?? {};
  const behind = (value: unknown): LimitParameter => {
    const named = typeof value === "string" ? WHOLE_PLACEHOLDER.exec(value) : null;
    const parameter = named === null ? undefined : pkg.parameters.find((p) => p.name === named[1] && p.type === "integer");
    return parameter === undefined ? { kind: "edit", why: NO_SETTING } : { kind: "set", parameter, auto: parameter.auto !== null && isAuto(record.values[parameter.name]) };
  };
  return { memory: behind(resources.cgroup_memory_bytes), cpu: behind(resources.cgroup_cpu_percent) };
}
