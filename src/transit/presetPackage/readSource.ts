// What `preset install`, `preset verify --package` and `preset needs` read before anything
// else: the package a source names, and the repeated `<name>=<value>` flags.

import { PackageError, readPackage, type PresetPackage } from "./manifest.js";
import { resolveLibrarySource, resolveSource } from "./source.js";

export type PackageSource = { ok: true; pkg: PresetPackage } | { ok: false; problems: readonly string[] };

/**
 * The package `source` names: a folder, a file in one, or `<name>[@<version>]` from
 * `library` (with `libraryOnly`, only the last). Its `preset` is the file the source named
 * when the folder has no package.yaml. Refuses a source that does not resolve, a package
 * that does not read, and a library package of another name or version than asked for.
 */
export function readPackageSource(source: string, opts: { cwd: string; library: string | null; libraryOnly?: boolean }): PackageSource {
  const resolved = opts.libraryOnly === true ? resolveLibrarySource(source, opts.library) : resolveSource(source, opts.cwd, opts.library);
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
  return { ok: true, pkg };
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
