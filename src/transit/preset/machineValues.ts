// The machine values of an installed preset. `nexus transit preset install` leaves each
// `{{ param.<name> }}` of a machine parameter (every `type: path` parameter) as written in
// the tracked preset file and keeps the values in `.preset-install.local.json`, which only
// this machine holds. Every read of the preset fills them in here, before it is parsed.
// This module reads the two records itself: it sits under preset/ so that loading a
// preset never imports the install code (presetPackage/ imports preset/, not the reverse).

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { fillNamedParameters, type SubstitutionValue } from "../presetPackage/substitute.js";
import type { ParameterValue } from "../presetPackage/values.js";

/** The tracked record of the last install, in `.nexus/transit/`. */
const TRACKED_INSTALL_RECORD = ".preset-install.json";

/** The machine-local record of the last install on this machine, beside the tracked one; never tracked. */
export const MACHINE_INSTALL_RECORD = ".preset-install.local.json";

/** `.preset-install.local.json`: what the last install on this machine resolved for this machine alone. */
export interface MachineInstallRecord {
  presetInstallLocal: 1;
  package: { name: string; version: string | null };
  /** The package folder installed from, absolute. */
  source: string;
  /** The absolute home folder `~` in `values` was expanded against. */
  home: string | null;
  /** The machine parameters' values, by name. */
  values: Record<string, ParameterValue>;
  /** Each `auto` value as the last install on this machine worked it out, by name; `{}` when it had none. */
  auto?: Record<string, number>;
  /**
   * sha256 of each machine file, and of each placed file git ignores, as the install on this
   * machine last wrote it, by path relative to `.nexus/transit/`.
   */
  files: Record<string, string>;
}

function readJson(file: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

function valuesOf(raw: unknown): Record<string, ParameterValue> {
  const out: Record<string, ParameterValue> = {};
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) if (typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) out[k] = v;
  }
  return out;
}

function autoOf(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) if (typeof v === "number" && Number.isSafeInteger(v)) out[k] = v;
  }
  return out;
}

function hashesOf(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) if (typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v)) out[k] = v;
  }
  return out;
}

/** The machine record in `transitDir`; null when it is absent, unreadable or malformed. */
export function readMachineInstallRecord(transitDir: string): MachineInstallRecord | null {
  const r = readJson(path.join(transitDir, MACHINE_INSTALL_RECORD));
  if (r === null || r.presetInstallLocal !== 1) return null;
  const pkg = r.package as Record<string, unknown> | null | undefined;
  if (pkg === null || typeof pkg !== "object" || typeof pkg.name !== "string") return null;
  if (pkg.version !== null && typeof pkg.version !== "string") return null;
  return {
    presetInstallLocal: 1,
    package: { name: pkg.name, version: pkg.version },
    source: typeof r.source === "string" ? r.source : "",
    home: typeof r.home === "string" && path.isAbsolute(r.home) ? r.home : null,
    values: valuesOf(r.values),
    auto: autoOf(r.auto),
    files: hashesOf(r.files),
  };
}

/** A string list, or null when `raw` is not one. */
export function stringList(raw: unknown): string[] | null {
  return Array.isArray(raw) && raw.every((x) => typeof x === "string") ? [...(raw)] : null;
}

/** What `fillPresetMachineValues` makes of a preset's text. */
export interface MachineFill {
  /** The text with each machine placeholder that has a value filled in; the text as given when there is nothing to fill. */
  text: string;
  /** A digest of the machine values the text used (and of those missing); null when the text uses none. */
  machineDigest: string | null;
  /** Machine parameters the text uses that this machine has no value for, sorted. */
  missing: string[];
  /** Why a value could not be filled in (a refusal of the text rule, a placeholder outside a scalar value), one line each. */
  problems: string[];
  /** The install that left the placeholders: its package and project folder; null when no record covers the file. */
  install: { package: string; projectDir: string } | null;
}

/** Whether `a` and `b` are the same file: the same absolute path, or the same real path. */
function sameFile(a: string, b: string): boolean {
  if (path.resolve(a) === path.resolve(b)) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/** The folder above `presetFile` whose `.preset-install.json` names it as its preset, and that record; null when none does. */
function coveringRecord(presetFile: string): { dir: string; record: Record<string, unknown> } | null {
  let dir = path.dirname(path.resolve(presetFile));
  for (;;) {
    const file = path.join(dir, TRACKED_INSTALL_RECORD);
    if (fs.existsSync(file)) {
      const record = readJson(file);
      if (record !== null && record.presetInstall === 1) {
        const preset = typeof record.preset === "string" ? record.preset : "preset.yaml";
        if (sameFile(path.resolve(dir, ...preset.split("/")), presetFile)) return { dir, record };
      }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** The project a board folder belongs to: `<project>` for `<project>/.nexus/transit`, else the folder itself. */
function projectOf(transitDir: string): string {
  const nexus = path.dirname(transitDir);
  return path.basename(transitDir) === "transit" && path.basename(nexus) === ".nexus" ? path.dirname(nexus) : transitDir;
}

/** The line a preset that uses a machine value this machine lacks fails with. */
export function missingMachineValuesMessage(missing: readonly string[], install: { package: string; projectDir: string }): string {
  return `this machine has no value for ${missing.join(", ")}; run nexus transit preset install ${install.package} --project ${install.projectDir}`;
}

/**
 * The preset text `text`, read from `presetFile`, with its machine placeholders filled in
 * from this machine's record. The record that covers the file is the first
 * `.preset-install.json` found walking up from the file's folder whose `preset` is that
 * file. Without one, with one naming no machine parameters, or with a text that uses
 * none, the text comes back as given and `machineDigest` is null. Only the named machine
 * placeholders are filled; every other `{{ … }}` stays. A filled YAML scalar stays on its
 * line, so a line number still points into the file on disk.
 */
export function fillPresetMachineValues(text: string, presetFile: string): MachineFill {
  const unchanged: MachineFill = { text, machineDigest: null, missing: [], problems: [], install: null };
  if (!text.includes("{{")) return unchanged;
  const covering = coveringRecord(presetFile);
  if (covering === null) return unchanged;
  const machine = stringList(covering.record.machineParameters) ?? [];
  if (machine.length === 0) return unchanged;
  const used = new Set<string>();
  for (const m of text.matchAll(/\{\{\s*param\.([^{}]*?)\s*\}\}/g)) if (machine.includes(m[1])) used.add(m[1]);
  if (used.size === 0) return unchanged;
  const pkg = covering.record.package as Record<string, unknown> | null | undefined;
  const install = { package: pkg !== null && typeof pkg === "object" && typeof pkg.name === "string" ? pkg.name : "<package>", projectDir: projectOf(covering.dir) };
  const local = readMachineInstallRecord(covering.dir);
  const values = new Map<string, SubstitutionValue>();
  const missing: string[] = [];
  for (const name of [...used].sort()) {
    const v = local !== null && local.package.name === install.package ? local.values[name] : undefined;
    if (v === undefined) missing.push(name);
    else values.set(name, { value: v, type: "path" });
  }
  const machineDigest = `sha256:${createHash("sha256")
    .update(JSON.stringify({ values: [...values].map(([name, v]) => [name, v.value]), missing }))
    .digest("hex")}`;
  if (values.size === 0) return { text, machineDigest, missing, problems: [], install };
  const rel = path.basename(presetFile);
  const r = fillNamedParameters(rel, Buffer.from(text, "utf8"), values);
  // A text that does not parse comes back as it was: loading it says why. Any other error (a
  // placeholder outside a scalar value) is a problem, never a silently unfilled placeholder.
  if (r.packageErrors.length > 0) {
    const problems = r.packageErrors.filter((e) => !/does not parse as YAML before substitution/.test(e));
    return { text, machineDigest, missing, problems, install };
  }
  return { text: r.bytes.toString("utf8"), machineDigest, missing, problems: r.refusals, install };
}
