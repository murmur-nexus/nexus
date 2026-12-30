import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import { isAlias, isMap, isSeq, parseDocument, type Document, type Node } from "yaml";

import { fillPresetMachineValues, formatIssue, loadPreset, missingMachineValuesMessage, PresetLoadError, type Preset, type PresetFileReference, type PresetIssue } from "../preset/index.js";
import {
  PACKAGE_FILE,
  PackageError,
  defaultCredentials,
  packageFileProblems,
  readPackage,
  referencesOutside,
  isInside,
  renderPackageFiles,
  reservedPathProblem,
  resolveValues,
  sourceLabel,
  typedValues,
  type PackageFile,
  type PresetPackage,
  type ResolvedValue,
} from "../presetPackage/index.js";
import { autoHostOf, autoValuesFor, type WorkedOut } from "../presetPackage/auto.js";
import { defaultHostProbe } from "../resources/host.js";
import { nexusVersionRefusal } from "../run/nexusVersionCheck.js";
import { loadProvingSet, PROVING_DIR, type ProvingSet } from "./canary.js";
import type { ReportPackage } from "./report.js";
import { errorMessage } from "../../util.js";

// What `nexus transit prove` runs: a plain preset folder, or a preset package rendered with
// its values, either way copied into the run's private temporary folder (`<T>/preset/`)
// with every workspace budget removed. Only `.git` and the board's own paths are left out
// of the copy; every `.murmur/` project store is kept byte for byte. A package whose proving
// set is beside it (`<package folder>.proving/`) has that folder copied to the same place
// beside the run's copy, as it is. The engine, the person steps, the stand-ins and the
// proving set all read those copies; the source folders are only ever read.

const PREFIX = "nexus transit prove";

/** A usage problem: printed with the usage hint, exit 2. */
export class ProveUsageError extends Error {}

/** git's folder: the one folder a copy never carries, at any depth. */
const GIT_DIR = ".git";

/** mur's project store: copied byte for byte, never rendered, so a judge capsule finds the artifacts `preset install` put there. */
const STORE_DIR = ".murmur";

/** `--set <name>=<value>` values by name, with `preset install`'s rules. Throws ProveUsageError. */
export function parseSets(raw: readonly string[]): Map<string, string> {
  const sets = new Map<string, string>();
  for (const r of raw) {
    const eq = r.indexOf("=");
    if (eq <= 0) throw new ProveUsageError(`${PREFIX}: --set takes <name>=<value>, got ${JSON.stringify(r)}`);
    const name = r.slice(0, eq);
    if (sets.has(name)) throw new ProveUsageError(`${PREFIX}: --set ${name} is given twice`);
    sets.set(name, r.slice(eq + 1));
  }
  return sets;
}

/** `<preset>` as a file: itself, or `preset.yaml` in it when it is a folder. */
export function presetFileOf(cwd: string, arg: string): string {
  const resolved = path.resolve(cwd, arg);
  try {
    if (fs.statSync(resolved).isDirectory()) return path.join(resolved, "preset.yaml");
  } catch {
    // Missing: said by the caller.
  }
  return resolved;
}

type ProveSource =
  /** A preset file and the folder it is in. */
  | { kind: "plain"; dir: string; presetFile: string }
  /** A package folder; `presetFile` is `<dir>/<pkg.preset>`, as the package ships it. */
  | { kind: "package"; dir: string; presetFile: string; pkg: PresetPackage };

type ProveSourceResult = { ok: true; source: ProveSource } | { ok: false; lines: string[] };

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function packageAt(dir: string): { ok: true; pkg: PresetPackage } | { ok: false; lines: string[] } {
  try {
    return { ok: true, pkg: readPackage(dir) };
  } catch (err) {
    if (err instanceof PackageError) return { ok: false, lines: err.problems.map((p) => `${PREFIX}: ${p}`) };
    throw err;
  }
}

/**
 * The nearest folder from `dir` up whose package.yaml reads as a preset package, or
 * null. A package.yaml that does not read as one (another tool's) is passed over.
 */
function enclosingPackage(dir: string): { dir: string; pkg: PresetPackage } | null {
  for (let at = dir; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, PACKAGE_FILE))) {
      const read = packageAt(at);
      if (read.ok) return { dir: at, pkg: read.pkg };
    }
    if (path.dirname(at) === at) return null;
  }
}

/**
 * What `<preset>` names: a folder holding package.yaml (or package.yaml, or the package's
 * preset file) is the package; any other file in a package folder, at any depth, is
 * refused; anything else is a plain preset, as a file or a folder holding preset.yaml.
 */
export function resolveProveSource(cwd: string, arg: string): ProveSourceResult {
  const resolved = path.resolve(cwd, arg);
  const packageDir = isDir(resolved) ? resolved : fs.existsSync(resolved) ? path.dirname(resolved) : null;
  if (packageDir !== null && fs.existsSync(path.join(packageDir, PACKAGE_FILE))) {
    const read = packageAt(packageDir);
    if (!read.ok) return read;
    const pkg = read.pkg;
    if (packageDir !== resolved) {
      const rel = path.relative(packageDir, resolved).split(path.sep).join("/");
      if (rel !== PACKAGE_FILE && rel !== pkg.preset) {
        return { ok: false, lines: [`${PREFIX}: ${resolved} is in the package ${pkg.name}, whose preset is ${pkg.preset}; name the package folder`] };
      }
    }
    return { ok: true, source: { kind: "package", dir: packageDir, presetFile: path.join(packageDir, ...pkg.preset.split("/")), pkg } };
  }
  const enclosing = packageDir !== null && packageDir !== resolved ? enclosingPackage(path.dirname(packageDir)) : null;
  if (enclosing !== null) {
    const rel = path.relative(enclosing.dir, resolved).split(path.sep).join("/");
    if (rel !== enclosing.pkg.preset) {
      return {
        ok: false,
        lines: [`${PREFIX}: ${resolved} is in the package ${enclosing.pkg.name}, whose preset is ${enclosing.pkg.preset}; name the package folder`],
      };
    }
    return { ok: true, source: { kind: "package", dir: enclosing.dir, presetFile: resolved, pkg: enclosing.pkg } };
  }
  const presetFile = presetFileOf(cwd, arg);
  if (!fs.existsSync(presetFile)) {
    return { ok: false, lines: [`${PREFIX}: no preset at ${presetFile}; name a preset file, or a folder that holds preset.yaml`] };
  }
  return { ok: true, source: { kind: "plain", dir: path.dirname(presetFile), presetFile } };
}

/** A package's files rendered with its values, or every problem as a refusal line. */
type RenderedSource = { ok: true; files: PackageFile[]; values: ResolvedValue[] } | { ok: false; lines: string[] };

function discard(): Writable {
  return new Writable({ write: (_chunk, _enc, cb) => cb() });
}

/**
 * The package's files and values, all in memory, as `preset install` resolves them:
 * `--set`, then `default_from` (git read in `projectDir`), then `default`. Nothing is
 * asked, no recorded install is read, and no folder is created (not even one a
 * `create: true` path names).
 */
export async function renderPackageSource(
  pkg: PresetPackage,
  sets: ReadonlyMap<string, string>,
  opts: { projectDir: string; env?: NodeJS.ProcessEnv; home?: string },
): Promise<RenderedSource> {
  const prefixed = (problems: readonly string[]) => problems.map((p) => `${PREFIX}: ${p}`);
  const listed = packageFileProblems(pkg);
  if (listed.problems.length > 0) return { ok: false, lines: prefixed(listed.problems) };
  const resolution = await resolveValues(pkg.parameters, {
    sets,
    recorded: {},
    ask: null,
    out: discard(),
    projectDir: opts.projectDir,
    ...(opts.env === undefined ? {} : { env: opts.env }),
    ...(opts.home === undefined ? {} : { home: opts.home }),
  });
  if (resolution.problems.length > 0) return { ok: false, lines: prefixed(resolution.problems) };
  // An `auto` value is worked out on this host, as an install here would.
  let worked: Map<string, WorkedOut>;
  try {
    worked = autoValuesFor(pkg, listed.files, resolution.values, defaultCredentials(pkg), () => autoHostOf(defaultHostProbe().read()));
  } catch (err) {
    return { ok: false, lines: prefixed([errorMessage(err)]) };
  }
  const render = renderPackageFiles(listed.files, typedValues(pkg, resolution.values, worked), defaultCredentials(pkg));
  if (render.problems.length > 0) return { ok: false, lines: prefixed(render.problems) };
  return { ok: true, files: render.files, values: resolution.values };
}

/** The report's `package`: its name, version, folder and each value with where it came from. */
export function reportPackage(pkg: PresetPackage, values: readonly ResolvedValue[]): ReportPackage {
  return {
    name: pkg.name,
    version: pkg.version,
    dir: pkg.dir,
    parameters: values.map((v) => ({ name: v.name, value: v.value, source: sourceLabel(v.source) })),
  };
}

function resolved(doc: Document, node: unknown): unknown {
  return isAlias(node) ? node.resolve(doc) : node;
}

/**
 * The preset text with `budget` removed from the top-level `workspace_provider`, from each
 * stage's and from each track's; comments and everything else kept. Aliases are followed,
 * so an anchored provider shared by several stages loses it once. Text that does not parse
 * as one YAML document is returned as it is, for the preset loader to report.
 */
export function withoutWorkspaceBudgets(text: string): string {
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length > 0) return text;
  const strip = (owner: unknown) => {
    const map = resolved(doc, owner);
    if (!isMap(map)) return;
    const provider = resolved(doc, map.get("workspace_provider", true));
    if (isMap(provider)) provider.delete("budget");
  };
  const items = (node: unknown): unknown[] => {
    const seq = resolved(doc, node);
    return isSeq(seq) ? seq.items : [];
  };
  const top = doc.contents as Node | null;
  strip(top);
  if (isMap(top)) {
    for (const stage of items(top.get("stages", true))) {
      strip(stage);
      const s = resolved(doc, stage);
      if (isMap(s)) for (const track of items(s.get("tracks", true))) strip(track);
    }
  }
  return String(doc);
}

/** Every workspace provider of the preset, effective ones included, has no budget. */
export function hasNoWorkspaceBudget(preset: Preset): boolean {
  if (preset.workspaceProvider !== null && preset.workspaceProvider.budget !== null) return false;
  for (const stage of preset.stages) {
    if (stage.workspaceProvider !== null && stage.workspaceProvider.budget !== null) return false;
    if (stage.effectiveWorkspaceProvider.budget !== null) return false;
    if (stage.work.kind !== "tracks") continue;
    for (const track of stage.work.tracks) {
      if (track.workspaceProvider !== null && track.workspaceProvider.budget !== null) return false;
      if (track.effectiveWorkspaceProvider.budget !== null) return false;
    }
  }
  return true;
}

function where(r: PresetFileReference): string {
  const parts: string[] = [];
  if (r.stage !== null) parts.push(`stage ${JSON.stringify(r.stage)}`);
  if (r.track !== null) parts.push(`track ${JSON.stringify(r.track)}`);
  return parts.length === 0 ? "" : `${parts.join(", ")}: `;
}

/**
 * Where a package's proving set is: `<package folder>.proving/` beside the folder (`beside`),
 * or `proving/` beside its preset file (`beside` null). Both, or neither, is refused.
 */
function packageKit(dir: string, presetFile: string): { ok: true; beside: string | null } | { ok: false; lines: string[] } {
  const beside = `${dir}.proving`;
  const inside = path.join(path.dirname(presetFile), PROVING_DIR);
  if (isDir(beside)) {
    if (isDir(inside)) return { ok: false, lines: [`${PREFIX}: ${beside} and ${inside} both hold a proving set; keep one`] };
    return { ok: true, beside };
  }
  if (isDir(inside)) return { ok: true, beside: null };
  return { ok: false, lines: [`${PREFIX}: no proving set for the package ${dir}; put its canaries in ${beside}/cards, or in ${inside}/cards`] };
}

/** The run's copy of the preset: where it is, the preset loaded from it with no budgets, and its proving set. */
interface PreparedRun {
  /** The run's private temporary folder, `realpath(mkdtemp(<os.tmpdir()>/nexus-prove-))`. */
  root: string;
  /** `<root>/preset`. */
  copyDir: string;
  /** The preset file in the copy. */
  runPresetFile: string;
  /** Loaded from the copy, every workspace budget removed. */
  preset: Preset;
  set: ProvingSet;
  /** A path under the copy as the same path under the source folder; any other path as it is. */
  shown: (abs: string) => string;
}

type PrepareResult = { ok: true; run: PreparedRun } | { ok: false; lines: string[] };

/**
 * Makes the run's temporary folder and copies the preset into `<root>/preset`: a
 * package's rendered files plus its `.murmur/` folders as they are, or a plain preset's
 * whole folder; either way less `.git` and the board's own paths. A package's proving set
 * that is beside its folder (`packageKit`) is copied beside `<root>/preset`, less `.git` only
 * and with nothing filled in. Removes every workspace budget from the copy's preset file,
 * loads it, checks the nexus version and loads the proving set from the copy. A roster or
 * template outside the source folder, and a package with no proving set or two, is refused
 * before anything is created; on any later refusal the temporary folder is removed.
 */
export async function prepareProveRun(input: {
  source: ProveSource;
  /** The rendered files, for a package; null for a plain preset. */
  files: readonly PackageFile[] | null;
  cwd: string;
  nexusVersion: string;
  /** A load warning line, as it is to be printed. */
  warn: (line: string) => void;
}): Promise<PrepareResult> {
  const { source, cwd } = input;
  const presetRel = path.relative(source.dir, source.presetFile);

  // Every roster and template inside the source folder, before anything is created. A
  // package's render is read as if it stood at the source, so the paths shown are the source's.
  let text: string;
  if (input.files !== null) {
    const rendered = input.files.find((f) => f.rel === presetRel.split(path.sep).join("/"));
    text = rendered === undefined ? "" : rendered.bytes.toString("utf8");
  } else {
    text = fs.readFileSync(source.presetFile, "utf8");
  }
  const outside = referencesOutside(text, source.presetFile, source.dir);
  if (outside.length > 0) {
    return {
      ok: false,
      lines: outside.map(
        (r) =>
          `${PREFIX}: ${where(r)}${r.field} ${r.abs} lies outside ${source.dir}; prove runs a copy of the preset's folder, so every file the preset names must be inside it`,
      ),
    };
  }

  let beside: string | null = null;
  if (source.kind === "package") {
    const kit = packageKit(source.dir, source.presetFile);
    if (!kit.ok) return kit;
    beside = kit.beside;
  }

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-prove-")));
  const copyDir = path.join(root, "preset");
  const runPresetFile = path.join(copyDir, presetRel);
  const kitCopy = beside === null ? null : path.join(root, path.basename(beside));
  // root ↔ the source folder's parent, so `../x` from the copy reads as `../x` from the source.
  const shown = (abs: string): string => {
    if (isInside(copyDir, abs)) return path.join(source.dir, path.relative(copyDir, abs));
    if (isInside(root, abs)) return path.join(path.dirname(source.dir), path.relative(root, abs));
    return abs;
  };
  const shownText = (text: string): string => text.split(copyDir).join(source.dir).split(root).join(path.dirname(source.dir));
  const refuse = (lines: string[]): PrepareResult => {
    fs.rmSync(root, { recursive: true, force: true });
    return { ok: false, lines };
  };

  try {
    if (input.files !== null) {
      writeFiles(copyDir, input.files);
      copyStores(source.dir, copyDir);
    } else {
      copyTree(source.dir, source.dir, copyDir);
    }
    // Not `copyTree`: the board's own paths (`docs/` and the rest) are reserved only inside a preset folder.
    if (beside !== null && kitCopy !== null) {
      fs.cpSync(beside, kitCopy, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (p) => path.basename(p) !== GIT_DIR,
      });
    }
  } catch (err) {
    return refuse([`${PREFIX}: ${source.dir} could not be copied for the run: ${errorMessage(err)}`]);
  }

  // The copy leaves both install records out, so an installed board's machine placeholders
  // are filled in here, from this machine's record, as every other read of the preset fills them.
  if (input.files === null) {
    const fill = fillPresetMachineValues(text, source.presetFile);
    if (fill.install !== null) {
      const problems = [...fill.problems];
      if (fill.missing.length > 0) problems.unshift(missingMachineValuesMessage(fill.missing, fill.install));
      if (problems.length > 0) {
        const issues = problems.map((message) => formatIssue({ file: source.presetFile, field: "(machine)", message }));
        return refuse([...issues, `${PREFIX}: the preset ${source.presetFile} did not load`]);
      }
      fs.writeFileSync(runPresetFile, fill.text);
    }
  }

  // Loaded as copied first, so every issue's line is the source's; then with no budgets.
  const shownIssue = (issue: PresetIssue) => formatIssue({ ...issue, file: shown(issue.file), message: shownText(issue.message) });
  try {
    const loaded = await loadPreset(runPresetFile);
    for (const w of loaded.warnings) input.warn(`warning: ${shownIssue(w)}`);
  } catch (err) {
    if (!(err instanceof PresetLoadError)) {
      fs.rmSync(root, { recursive: true, force: true });
      throw err;
    }
    const last =
      source.kind === "package"
        ? `${PREFIX}: the preset ${source.presetFile} does not load once its parameters are filled in`
        : `${PREFIX}: the preset ${source.presetFile} did not load`;
    return refuse([...err.issues.map(shownIssue), last]);
  }
  const notRemoved = `${PREFIX}: the workspace budgets of ${source.presetFile} could not be removed for the run`;
  let preset: Preset;
  try {
    fs.writeFileSync(runPresetFile, withoutWorkspaceBudgets(fs.readFileSync(runPresetFile, "utf8")));
    preset = (await loadPreset(runPresetFile)).preset;
  } catch (err) {
    if (!(err instanceof PresetLoadError)) {
      fs.rmSync(root, { recursive: true, force: true });
      throw err;
    }
    return refuse([...err.issues.map(shownIssue), notRemoved]);
  }
  if (!hasNoWorkspaceBudget(preset)) return refuse([notRemoved]);

  const tooOld = nexusVersionRefusal(preset, input.nexusVersion, "prove");
  if (tooOld !== null) return refuse([tooOld]);

  const loaded = loadProvingSet(runPresetFile, preset, cwd, shown, kitCopy);
  if (!loaded.ok) return refuse(loaded.problems);
  return { ok: true, run: { root, copyDir, runPresetFile, preset, set: loaded.set, shown } };
}

function writeFiles(dest: string, files: readonly PackageFile[]): void {
  for (const f of files) {
    const target = path.join(dest, ...f.rel.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.bytes, { mode: f.executable ? 0o755 : 0o644 });
  }
}

/** Whether the copy leaves out `rel` (relative to the source folder, `/`-separated): `.git` at any depth, or one of the board's own paths. */
function leftOut(rel: string, isDirectory: boolean): boolean {
  if (rel === "") return false;
  if (rel.split("/").includes(GIT_DIR)) return true;
  if (reservedPathProblem(rel) !== null) return true;
  // scripts/crd_*/ is reserved for what is under it: the folder itself is left out too.
  return isDirectory && reservedPathProblem(`${rel}/_`) !== null;
}

/**
 * `from` (a folder under, or equal to, `srcRoot`) copied to the same relative path under
 * `destRoot`, less what `leftOut` names. Bytes and modes are kept; a symlink is copied as a
 * symlink with its target text as it is.
 */
function copyTree(srcRoot: string, from: string, destRoot: string): void {
  fs.cpSync(from, path.join(destRoot, path.relative(srcRoot, from)), {
    recursive: true,
    verbatimSymlinks: true,
    filter: (p) => !leftOut(path.relative(srcRoot, p).split(path.sep).join("/"), fs.lstatSync(p).isDirectory()),
  });
}

/**
 * Every `.murmur/` folder under the package folder `src`, copied as it is to the same path
 * under `dest`. Neither `.git` nor a symlinked folder is descended into, and a store under
 * one of the board's own paths is left out, as the plain copy leaves it.
 */
function copyStores(src: string, dest: string): void {
  const walk = (abs: string, rel: string) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (leftOut(childRel, true)) continue;
      const childAbs = path.join(abs, entry.name);
      if (entry.name === STORE_DIR) copyTree(src, childAbs, dest);
      else walk(childAbs, childRel);
    }
  };
  walk(src, "");
}
