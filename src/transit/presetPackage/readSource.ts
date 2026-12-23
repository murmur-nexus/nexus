// What `preset install`, `preset verify --package` and `preset needs` read before anything
// else: the package a source names (a folder, a library package or a packed preset), and the
// repeated `<name>=<value>` flags.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ARCHIVE_SUFFIX, archiveName, openPresetArchive } from "./archive.js";
import { PackageError, readPackage, type PresetPackage } from "./manifest.js";
import { resolveLibrarySource, resolveSource } from "./source.js";
import type { Json } from "./summary.js";

/**
 * A package read from its source. `archive` is the packed preset's absolute path when the
 * source named one (a `.mur.zip` or a store reference), else null. `permissions` holds what each
 * capsule of an archive may do, by its manifest's path in the package, from the summary made
 * again from the archive's files, never from the packed one; null for a folder or a library
 * package. `release()` removes the
 * folder an archive's files were read from; it does nothing for a folder or a library
 * package. Every caller calls it once it is done with `pkg.dir`.
 */
export type PackageSource =
  | { ok: true; pkg: PresetPackage; archive: string | null; permissions: ReadonlyMap<string, Json> | null; release(): void }
  | { ok: false; problems: readonly string[] };

/** `<scope>/<name>[@<version>]`: a preset mur stored, by its full name. */
export const STORE_REFERENCE = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)(?:@(.+))?$/;

/** The scope mur stores a local file under. */
const LOCAL_SCOPE = "local";

/** The folder `mur install -g` stores artifacts under, and a project's. */
export function storeRoots(opts: { home?: string; project?: string | null }): string[] {
  const roots = [path.join(opts.home ?? os.homedir(), ".murmur", "artifacts")];
  if (opts.project !== undefined && opts.project !== null) roots.push(path.join(opts.project, ".murmur", "artifacts"));
  return roots;
}

/** The versions of `<scope>/<name>` either store holds an archive of, sorted. */
function storedVersions(roots: readonly string[], scope: string, name: string): string[] {
  const out = new Set<string>();
  for (const root of roots) {
    let versions: string[];
    try {
      versions = fs.readdirSync(path.join(root, scope, name));
    } catch {
      continue;
    }
    for (const v of versions) if (fs.existsSync(path.join(root, scope, name, v, archiveName(name, v)))) out.add(v);
  }
  return [...out].sort();
}

/** The archive a store reference names, or why there is none. */
function storeArchive(m: RegExpExecArray, opts: SourceOptions): { file: string; name: string; version: string } | { problem: string } {
  const [ref, scope, name, version] = m;
  const roots = storeRoots(opts);
  if (version === undefined) {
    const held = storedVersions(roots, scope, name);
    return {
      problem: `${ref} names no version: give ${ref}@<version>; ${held.length === 0 ? `no store holds ${scope}/${name} (${roots.join(", ")})` : `the store holds ${held.join(", ")}`}`,
    };
  }
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version)) return { problem: `${ref}: the version must be a version such as 1.2.0, got ${JSON.stringify(version)}` };
  const candidates = roots.map((root) => path.join(root, scope, name, version, archiveName(name, version)));
  const found = candidates.find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  if (found === undefined) {
    // No registry source serves the scope `local`: mur fills it only from a file, and reads a path only when it names a folder.
    const way = scope === LOCAL_SCOPE ? `store it with mur install -g <folder>/${archiveName(name, version)}` : `install it with mur install -g ${ref}`;
    return { problem: `${ref} is not in the store: there is no ${candidates.join(", and no ")}; ${way}` };
  }
  return { file: found, name, version };
}

interface SourceOptions {
  cwd: string;
  library: string | null;
  /** Take a name, never a path: `<name>[@<version>]` from `library`, or `<scope>/<name>@<version>` from the user's store alone. */
  namesOnly?: boolean;
  /** The project a store reference is looked for in, after the user's store; null or absent: none. Ignored with `namesOnly`. */
  project?: string | null;
  /** The home folder whose `.murmur/artifacts/` is the user's store. Default: os.homedir(). */
  home?: string;
}

const nothingToRelease = () => {};

/**
 * The package `source` names: a folder, a file in one, a packed preset (`<file>.mur.zip`), a
 * stored one (`<scope>/<name>@<version>`, from the user's store then the project's), or
 * `<name>[@<version>]` from `library`. With `namesOnly`, only the last two, the stored one from
 * the user's store alone, and `source` is never looked for as a path. Its `preset` is the
 * file the source named when the folder has no package.yaml. Refuses a source that does not
 * resolve, a package that does not read, an archive `openPresetArchive` refuses, and a library
 * package of another name or version than asked for.
 */
export function readPackageSource(source: string, opts: SourceOptions): PackageSource {
  const namesOnly = opts.namesOnly === true;
  let exists = false;
  if (!namesOnly) {
    const abs = path.resolve(opts.cwd, source);
    exists = fs.existsSync(abs);
    if (source.endsWith(ARCHIVE_SUFFIX) && (!exists || fs.statSync(abs).isFile())) {
      if (!exists) return { ok: false, problems: [`there is no packed preset at ${abs}`] };
      const opened = openPresetArchive(abs, null);
      return opened.ok ? { ok: true, pkg: opened.pkg, archive: abs, permissions: opened.permissions, release: opened.release } : opened;
    }
  }
  const ref = exists ? null : STORE_REFERENCE.exec(source);
  if (ref !== null) {
    const stored = storeArchive(ref, namesOnly ? { ...opts, project: null } : opts);
    if ("problem" in stored) return { ok: false, problems: [stored.problem] };
    const opened = openPresetArchive(stored.file, { name: stored.name, version: stored.version });
    return opened.ok ? { ok: true, pkg: opened.pkg, archive: stored.file, permissions: opened.permissions, release: opened.release } : opened;
  }
  const resolved = namesOnly ? resolveLibrarySource(source, opts.library) : resolveSource(source, opts.cwd, opts.library);
  if (!resolved.ok) return { ok: false, problems: [resolved.message] };
  let pkg: PresetPackage;
  try {
    pkg = readPackage(resolved.dir);
  } catch (err) {
    if (err instanceof PackageError) return { ok: false, problems: err.problems };
    throw err;
  }
  if (resolved.presetFile !== null && !pkg.hasManifest) pkg = { ...pkg, preset: resolved.presetFile };
  if (resolved.library !== null) {
    if (pkg.hasManifest && pkg.name !== resolved.library.name) {
      return { ok: false, problems: [`${resolved.dir}/package.yaml names the package ${pkg.name}, but the library folder is ${resolved.library.name}; the names must match`] };
    }
    if (resolved.library.version !== null && pkg.version !== resolved.library.version) {
      const held = pkg.version === null ? `${pkg.name} with no version` : `${pkg.name} ${pkg.version}`;
      return { ok: false, problems: [`the library holds ${held}, not ${resolved.library.version}`] };
    }
  }
  return { ok: true, pkg, archive: null, permissions: null, release: nothingToRelease };
}

/**
 * The values of a repeated `<name>=<value>` flag, by name. `form` is how the flag's value is
 * written in the message for one without `=` or with an empty name; a name given twice is
 * refused too. The value is everything after the first `=`, and may be empty.
 */
export function parseAssignments(flag: string, form: string, raws: readonly string[]): { ok: true; values: Map<string, string> } | { ok: false; message: string } {
  const values = new Map<string, string>();
  for (const raw of raws) {
    const eq = raw.indexOf("=");
    if (eq <= 0) return { ok: false, message: `${flag} takes ${form}, got ${JSON.stringify(raw)}` };
    const name = raw.slice(0, eq);
    if (values.has(name)) return { ok: false, message: `${flag} ${name} is given twice` };
    values.set(name, raw.slice(eq + 1));
  }
  return { ok: true, values };
}
