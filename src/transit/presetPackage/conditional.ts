// `conditional_files`: the package files placed only under some parameter values. An entry
// names a file or folder of the package; its files are placed only when every parameter its
// `when` names resolves to the value given there. Files no entry covers are always placed.
// Install and `preset verify --package` select after rendering every file; `nexus transit
// prove` never selects. Install and `preset needs` refuse a preset that names a file an entry
// leaves out (`leftOutReferenceProblems`), a roster's `source:` member's murmur.yaml among them
// (`withRosterMembers`). Nothing here reads or writes a file.

import path from "node:path";

import { readRosterText } from "../preset/rosterMembers.js";
import type { PackageFile } from "./files.js";
import type { ConditionalFiles, PresetPackage } from "./manifest.js";
import type { ParameterValue } from "./values.js";

/** `<name> is <value>` per pair, joined with ` and `; every value printed bare. */
export function describeWhen(when: Readonly<Record<string, ParameterValue>>): string {
  return Object.entries(when)
    .map(([name, value]) => `${name} is ${String(value)}`)
    .join(" and ");
}

/** Whether the entry at `entryPath` covers the package file `rel`: the file itself, or any file under it as a folder. */
export function covers(entryPath: string, rel: string): boolean {
  const key = entryPath.replace(/\/+$/, "");
  if (key === "" || key === ".") return true;
  return rel === key || rel.startsWith(`${key}/`);
}

/**
 * The problems of `pkg.conditionalFiles` against the package's file listing: an entry that
 * covers no file, one that covers the preset file, and two entries covering one file.
 */
export function conditionalFileProblems(pkg: PresetPackage, files: readonly PackageFile[]): string[] {
  const problems: string[] = [];
  const held: (readonly string[])[] = pkg.conditionalFiles.map((c) => files.filter((f) => covers(c.path, f.rel)).map((f) => f.rel));
  pkg.conditionalFiles.forEach((c, i) => {
    const at = `package.yaml conditional_files[${i}]`;
    if (held[i].length === 0) problems.push(`${at}: path ${c.path} holds no file of the package ${pkg.dir}`);
    else if (held[i].includes(pkg.preset)) problems.push(`${at}: path ${c.path} holds ${pkg.preset}; the preset file ${pkg.preset} is always placed`);
  });
  for (let i = 0; i < held.length; i++) {
    for (let j = i + 1; j < held.length; j++) {
      const shared = held[i].find((rel) => held[j].includes(rel));
      if (shared !== undefined) problems.push(`package.yaml conditional_files[${i}] and conditional_files[${j}] both hold ${shared}`);
    }
  }
  return problems;
}

/** A package file a `conditional_files` entry leaves out under the values given. */
export interface LeftOutFile {
  rel: string;
  /** The entry's condition, as `describeWhen` prints it. */
  when: string;
}

/** One entry whose condition does not hold: what `preset install` prints as `not placed`. */
export interface NotPlaced {
  /** The entry's `path`, as written (trailing `/` kept). */
  path: string;
  when: Record<string, ParameterValue>;
  /** How many package files it holds. */
  files: number;
}

/** What `selectPackageFiles` makes. */
export interface FileSelection {
  /** The files to place, in the order given. */
  placed: PackageFile[];
  /** The files an entry whose condition does not hold leaves out, in the order given. */
  leftOut: LeftOutFile[];
  /** Each entry whose condition does not hold, in `package.yaml` order. */
  notPlaced: NotPlaced[];
}

/** Whether every parameter `entry.when` names has, in `values`, exactly the value given. */
function holds(entry: ConditionalFiles, values: ReadonlyMap<string, ParameterValue>): boolean {
  return Object.entries(entry.when).every(([name, value]) => values.has(name) && values.get(name) === value);
}

/**
 * What `entry` does with its files when some parameters have no value: `leftOut` when a
 * parameter its `when` names has another value, else `undecided` when one has none, else
 * `placed`.
 */
export function entryState(entry: Pick<ConditionalFiles, "when">, values: ReadonlyMap<string, ParameterValue>, unset: ReadonlySet<string>): "placed" | "leftOut" | "undecided" {
  const when = Object.entries(entry.when);
  if (when.some(([name, value]) => !unset.has(name) && values.get(name) !== value)) return "leftOut";
  return when.some(([name]) => unset.has(name)) ? "undecided" : "placed";
}

/**
 * The credentials of `pkg` the values select: each with no `when`, and each whose `when`
 * holds under `values` (`entryState` is `placed`). Every credential still renders; only these
 * are reported, checked and listed in "left to do".
 */
export function selectedCredentials<C extends { when: Readonly<Record<string, ParameterValue>> | null }>(credentials: readonly C[], values: ReadonlyMap<string, ParameterValue>): C[] {
  return credentials.filter((c) => c.when === null || entryState({ when: c.when }, values, new Set()) === "placed");
}

/**
 * `files` (a render of every package file) split by `pkg.conditionalFiles` under `values`:
 * a file no entry covers is placed; one an entry covers is placed only when that entry's
 * condition holds.
 */
export function selectPackageFiles(
  pkg: PresetPackage,
  files: readonly PackageFile[],
  values: readonly { name: string; value: ParameterValue }[],
): FileSelection {
  const byName = new Map(values.map((v) => [v.name, v.value]));
  const unmet = pkg.conditionalFiles.filter((c) => !holds(c, byName));
  const selection: FileSelection = { placed: [], leftOut: [], notPlaced: [] };
  const counts = new Map<ConditionalFiles, number>();
  for (const f of files) {
    const entry = unmet.find((c) => covers(c.path, f.rel));
    if (entry === undefined) selection.placed.push(f);
    else {
      selection.leftOut.push({ rel: f.rel, when: describeWhen(entry.when) });
      counts.set(entry, (counts.get(entry) ?? 0) + 1);
    }
  }
  for (const c of unmet) selection.notPlaced.push({ path: c.path, when: { ...c.when }, files: counts.get(c) ?? 0 });
  return selection;
}

/** The line `preset install` prints, under `files`, for an entry not placed. */
export function formatNotPlaced(n: NotPlaced): string {
  return `not placed ${n.path} (${n.files} ${n.files === 1 ? "file" : "files"}): placed only when ${describeWhen(n.when)}`;
}

/** A file the preset file names, relative to the package root with `/` separators. */
export interface NamedReference {
  stage: string | null;
  track: string | null;
  field: "roster" | "template";
  rel: string;
}

function referenceWhere(r: NamedReference): string {
  if (r.stage === null) return r.field;
  const at = `stage ${JSON.stringify(r.stage)}${r.track === null ? "" : `, track ${JSON.stringify(r.track)}`}`;
  return `${at}, ${r.field}`;
}

/**
 * `refs` with each roster reference followed by its `source:` members' murmur.yaml, as
 * references of the same stage and track, so an entry that leaves out a member's folder is
 * refused as a file the preset names. `rosterText` gives a package file's text by its
 * relative path, or null; a roster reference is its folder (holding roster.yaml) or the file.
 * A roster.yaml that does not read, and a member whose source still holds a placeholder, add
 * nothing: loading the preset says why.
 */
export function withRosterMembers(refs: readonly NamedReference[], rosterText: (rel: string) => string | null): NamedReference[] {
  const out: NamedReference[] = [];
  for (const r of refs) {
    out.push(r);
    if (r.field !== "roster") continue;
    const rel = [path.posix.join(r.rel, "roster.yaml"), r.rel].find((candidate) => rosterText(candidate) !== null);
    if (rel === undefined) continue;
    let members;
    try {
      members = readRosterText(rosterText(rel)!, path.posix.join("/", rel)).members;
    } catch {
      continue;
    }
    for (const m of members) {
      if (m.form !== "source" || m.source.includes("{{")) continue;
      const manifest = path.posix.relative("/", path.posix.join(path.posix.dirname(path.posix.join("/", rel)), m.source, "murmur.yaml"));
      if (manifest.startsWith("..")) continue;
      out.push({ stage: r.stage, track: r.track, field: "roster", rel: manifest });
    }
  }
  return out;
}

/**
 * One problem line per not-placed entry that holds at least one reference; empty when none
 * does. A reference belongs to the first entry of `notPlaced` that covers it, or that it
 * covers as a folder; the line names the entry's first reference in `refs` order, how many
 * other files the preset names under the entry, the entry's condition and the `--set`
 * flags that would place it.
 */
export function leftOutReferenceProblems(refs: readonly NamedReference[], notPlaced: readonly NotPlaced[]): string[] {
  const held = new Map<NotPlaced, NamedReference[]>();
  for (const r of refs) {
    const entry = notPlaced.find((n) => covers(n.path, r.rel) || covers(r.rel, n.path));
    if (entry === undefined) continue;
    const list = held.get(entry) ?? [];
    list.push(r);
    held.set(entry, list);
  }
  const problems: string[] = [];
  for (const n of notPlaced) {
    const list = held.get(n);
    if (list === undefined) continue;
    const first = list[0];
    const distinct = new Set(list.map((r) => r.rel)).size;
    const others = distinct - 1;
    const more = others === 0 ? "" : ` and ${others} more ${others === 1 ? "file" : "files"} under ${n.path.replace(/\/+$/, "")}/`;
    const it = distinct === 1 ? "it" : "them";
    const sets = Object.entries(n.when)
      .map(([name, value]) => `--set ${name}=${String(value)}`)
      .join(" ");
    problems.push(
      `the preset names ${first.rel} (${referenceWhere(first)})${more}, which package.yaml places only when ${describeWhen(n.when)}; to place ${it} give ${sets}, or change the value that makes the preset name ${it}`,
    );
  }
  return problems;
}
