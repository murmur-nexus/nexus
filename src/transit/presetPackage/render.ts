// A package's files rendered with its values, in memory: the pieces `nexus transit preset
// install`, `preset verify`, `preset needs` and `nexus transit prove` share. Nothing here
// writes a file.

import fs from "node:fs";
import path from "node:path";

import { presetFileReferences, type PresetFileReference } from "../preset/index.js";
import { readRoster } from "../preset/rosterMembers.js";
import { conditionalFileProblems, selectPackageFiles, type LeftOutFile, type NotPlaced } from "./conditional.js";
import { listPackageFiles, type PackageFile } from "./files.js";
import type { PresetPackage } from "./manifest.js";
import { parameterOccurrences, parameterPlaceholders, renderFile, unknownLineErrors, unknownParameterErrors, type RenderOptions, type SubstitutionValue } from "./substitute.js";
import type { ResolvedValue } from "./values.js";
import { isAutoValue, type WorkedOut } from "./auto.js";

/**
 * The package's files (all but `package.yaml`), and every problem that stops it before any
 * value is resolved: the listing's, the preset file missing from the package, a
 * `conditional_files` entry that holds no file, holds the preset file or shares a file
 * with another entry, a `script_capsules` path the package does not hold, a `{{ param.<name> }}` or `{{ credential.<name> }}` naming nothing the package declares,
 * in a file, in `after_install` or in a credential's description.
 */
export function packageFileProblems(pkg: PresetPackage): { files: PackageFile[]; problems: string[] } {
  const listed = listPackageFiles(pkg.dir);
  const problems = [...listed.problems];
  if (!listed.files.some((f) => f.rel === pkg.preset)) problems.push(`the preset file ${pkg.preset} is not in the package ${pkg.dir}`);
  problems.push(...conditionalFileProblems(pkg, listed.files));
  pkg.scriptCapsules.forEach((rel, i) => {
    if (!listed.files.some((f) => f.rel === rel)) problems.push(`package.yaml script_capsules[${i}]: ${rel} is not a file of the package ${pkg.dir}`);
  });
  const declared = new Set(pkg.parameters.map((p) => p.name));
  const declaredCredentials = new Set(pkg.credentials.map((c) => c.name));
  problems.push(...unknownParameterErrors(listed.files, declared, declaredCredentials));
  const autoNames = new Set(pkg.parameters.filter((p) => p.auto !== null).map((p) => p.name));
  const presetFile = listed.files.find((f) => f.rel === pkg.preset);
  if (presetFile !== undefined && autoNames.size > 0) {
    for (const o of parameterOccurrences(presetFile.bytes)) {
      if (autoNames.has(o.name)) problems.push(`${pkg.preset} line ${o.line}: {{ param.${o.name} }} takes auto, whose value belongs to one machine; the preset file may not use it`);
    }
  }
  pkg.afterInstall.forEach((l, i) => problems.push(...unknownLineErrors(`package.yaml after_install[${i}]`, l, declared, declaredCredentials)));
  pkg.credentials.forEach((c, i) => {
    if (c.description !== null) problems.push(...unknownLineErrors(`package.yaml credentials[${i}].description`, c.description, declared, declaredCredentials));
  });
  return { files: listed.files, problems };
}

/**
 * Each resolved value with its parameter's type, as `renderFile` takes them. A value that is
 * `auto` takes its number from `auto` (auto.ts); an `auto: cpu` one also leaves its key out
 * of a YAML file where it stands alone (`omitWhole`). Throws, naming the parameter, for an
 * `auto` value `auto` lacks: a caller that did not work it out never writes `auto` into a file.
 */
export function typedValues(
  pkg: PresetPackage,
  values: readonly Pick<ResolvedValue, "name" | "value">[],
  auto: ReadonlyMap<string, WorkedOut> = new Map(),
): Map<string, SubstitutionValue> {
  const typed = new Map<string, SubstitutionValue>();
  for (const v of values) {
    const type = pkg.parameters.find((p) => p.name === v.name)!.type;
    if (!isAutoValue(pkg, v)) {
      typed.set(v.name, { value: v.value, type });
      continue;
    }
    const worked = auto.get(v.name);
    if (worked === undefined) throw new Error(`parameter ${v.name} is auto, and its value was not worked out for this host`);
    typed.set(v.name, worked.rule === "cpu" ? { value: worked.value, type: "integer", omitWhole: true } : { value: worked.value, type: "integer" });
  }
  return typed;
}

/** Each declared credential's default variable, by name: what an install with no `--credential` and no record writes. */
export function defaultCredentials(pkg: PresetPackage): Map<string, string> {
  return new Map(pkg.credentials.map((c) => [c.name, c.default]));
}

/**
 * Every file rendered with `typed` and each credential's variable, executable bits kept;
 * problems are the package errors, then the refusals. `opts.leave` names the parameters
 * whose placeholders stay as written.
 */
export function renderPackageFiles(
  files: readonly PackageFile[],
  typed: ReadonlyMap<string, SubstitutionValue>,
  credentials: ReadonlyMap<string, string> = new Map(),
  opts: RenderOptions = {},
): { files: PackageFile[]; problems: string[] } {
  const rendered: PackageFile[] = [];
  const packageErrors: string[] = [];
  const refusals: string[] = [];
  for (const f of files) {
    const r = renderFile(f.rel, f.bytes, typed, credentials, opts);
    packageErrors.push(...r.packageErrors);
    refusals.push(...r.refusals);
    rendered.push({ rel: f.rel, bytes: r.bytes, executable: f.executable });
  }
  return { files: rendered, problems: [...packageErrors, ...refusals] };
}

/**
 * The package's machine parameters: every parameter of `type: path`. A value of one
 * belongs to the machine that installed it and never reaches a tracked file.
 */
export function machineParameters(pkg: PresetPackage): string[] {
  return pkg.parameters.filter((p) => p.type === "path").map((p) => p.name);
}

/** A package rendered for one machine: the files a project tracks, the files only this machine holds, and both forms of the render. */
export interface PackageLayout {
  /** The preset file with every machine placeholder left as written, and every file that holds none, fully rendered. Sorted as the package lists them. */
  tracked: PackageFile[];
  /** Every file other than the preset file that holds a machine placeholder, fully rendered. */
  machine: PackageFile[];
  /** Every file fully rendered: what a temporary load of the render reads. */
  full: PackageFile[];
  /** The package errors, then the refusals, each once. */
  problems: string[];
}

/**
 * The package's files split by where they live. `presetRel` is the preset file: it stays
 * tracked with each `{{ param.<machine> }}` left as written, and Transit fills those in on
 * every read. Any other file holding a machine placeholder (once the other parameters are
 * filled in) is a machine file, written fully rendered and kept out of git.
 */
export function renderPackageLayout(
  files: readonly PackageFile[],
  typed: ReadonlyMap<string, SubstitutionValue>,
  credentials: ReadonlyMap<string, string>,
  opts: { presetRel: string; machine: ReadonlySet<string> },
): PackageLayout {
  const full = renderPackageFiles(files, typed, credentials);
  const tracked: PackageFile[] = [];
  const machine: PackageFile[] = [];
  const problems = [...full.problems];
  full.files.forEach((rendered, i) => {
    const f = files[i];
    if (opts.machine.size === 0) {
      tracked.push(rendered);
      return;
    }
    const left = renderFile(f.rel, f.bytes, typed, credentials, { leave: opts.machine });
    for (const p of [...left.packageErrors, ...left.refusals]) if (!problems.includes(p)) problems.push(p);
    if (f.rel === opts.presetRel) tracked.push({ rel: f.rel, bytes: left.bytes, executable: f.executable });
    else if (parameterPlaceholders(left.bytes).some((name) => opts.machine.has(name))) machine.push(rendered);
    else tracked.push(rendered);
  });
  return { tracked, machine, full: full.files, problems };
}

/**
 * `layout` cut down to the files `conditional_files` places under `values`, by path, in all
 * three of its lists, with what `selectPackageFiles` says about the files it leaves out.
 */
export function selectLayout(
  pkg: PresetPackage,
  layout: PackageLayout,
  values: readonly { name: string; value: ResolvedValue["value"] }[],
): { layout: PackageLayout; leftOut: LeftOutFile[]; notPlaced: NotPlaced[] } {
  const selection = selectPackageFiles(pkg, layout.full, values);
  const placed = new Set(selection.placed.map((f) => f.rel));
  const keep = (files: readonly PackageFile[]): PackageFile[] => files.filter((f) => placed.has(f.rel));
  return {
    layout: { tracked: keep(layout.tracked), machine: keep(layout.machine), full: selection.placed, problems: layout.problems },
    leftOut: selection.leftOut,
    notPlaced: selection.notPlaced,
  };
}

/** Whether `p` is `root` or inside it. */
export function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * The roster and template references of the preset text `text` (read as the file
 * `presetFile`, relative paths against its folder) that lie outside `root`. Empty when
 * the text does not validate: loading it reports that.
 */
export function referencesOutside(text: string, presetFile: string, root: string): PresetFileReference[] {
  return presetFileReferences(text, { file: presetFile, baseDir: path.dirname(presetFile) }).filter((r) => !isInside(root, r.abs));
}

/** The refusal of a roster member whose `source:` folder lies outside the package; `rosterRel` is roster.yaml's path in the package. */
export function sourceOutsideProblem(rosterRel: string, member: string, source: string): string {
  return `${rosterRel}: member ${member}: source ${source} lies outside the package; every file a preset names must be inside the package folder, or it would not travel with it`;
}

/**
 * The refusal of each `source:` member, of each roster the preset text `text` (read as the file
 * `presetFile`) binds, whose folder lies outside `root`, the folder the package was rendered in.
 * A roster.yaml that cannot be read gives none: loading the preset reports it.
 */
export function rosterSourcesOutside(text: string, presetFile: string, root: string): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const r of presetFileReferences(text, { file: presetFile, baseDir: path.dirname(presetFile) })) {
    if (r.field !== "roster" || !isInside(root, r.abs)) continue;
    const file = path.basename(r.abs) === "roster.yaml" ? r.abs : path.join(r.abs, "roster.yaml");
    if (seen.has(file) || !fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    seen.add(file);
    let members;
    try {
      members = readRoster(file).members;
    } catch {
      continue;
    }
    const rel = path.relative(root, file).split(path.sep).join("/");
    for (const m of members) if (m.form === "source" && !isInside(root, m.folder)) problems.push(sourceOutsideProblem(rel, m.name, m.source));
  }
  return problems;
}

/** `stage "<stage>", track "<track>"`, leaving out what is null. */
export function referenceWhere(stage: string | null, track: string | null): string {
  return `${stage === null ? "" : `stage ${JSON.stringify(stage)}`}${track === null ? "" : `, track ${JSON.stringify(track)}`}`;
}

/**
 * The refusal of a file the preset names outside the package. `abs` is the file as resolved
 * under `root`, the folder the preset was read in; `pkgDir` is the package's own folder.
 */
export function outsideProblem(at: string, field: string, abs: string, root: string, pkgDir: string): string {
  const rel = path.relative(root, abs);
  const shown = path.isAbsolute(rel) ? abs : rel;
  const real = path.isAbsolute(rel) ? abs : path.resolve(pkgDir, rel);
  return `${at}: ${field} ${shown} (${real}) lies outside the package; every file a preset names must be inside the package folder, or it would not travel with it`;
}
