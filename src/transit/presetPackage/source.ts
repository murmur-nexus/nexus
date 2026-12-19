// What `nexus transit preset install <source>` installs: a folder, the folder a file is in,
// or a package by name (and version) from a preset library: a target's `presets` folder, or the
// `presets/transit/` folder of the checkout nexus runs from. The npm package holds no presets.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PACKAGE_FILE, PACKAGE_NAME, PACKAGE_VERSION } from "./manifest.js";

/**
 * The preset library of the running nexus: the first `presets/transit/` folder above this
 * module, which a checkout of nexus has; null when there is none, as in the npm package.
 */
export function defaultPresetLibrary(from: string = fileURLToPath(import.meta.url)): string | null {
  let dir = path.dirname(from);
  for (;;) {
    const candidate = path.join(dir, "presets", "transit");
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // not here; keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Why a name resolves to nothing without a library, and where to get the presets. */
const NO_LIBRARY =
  "this nexus comes without presets: clone https://github.com/murmur-nexus/nexus and give a folder of its presets/transit/ " +
  "(for target provision, set presets in targets.yaml to that presets/transit/)";

export type ResolvedSource =
  | {
      ok: true;
      /** The package folder, absolute. */
      dir: string;
      /** The preset file a file source named, relative to `dir`, when its folder has no package.yaml. */
      presetFile: string | null;
      /** Set for a library source: the version asked for with `<name>@<version>`, if any. */
      library: { name: string; version: string | null } | null;
    }
  | { ok: false; message: string };

function libraryNames(library: string): string[] {
  try {
    return fs
      .readdirSync(library, { withFileTypes: true })
      .filter((e) => e.isDirectory() && (fs.existsSync(path.join(library, e.name, PACKAGE_FILE)) || fs.existsSync(path.join(library, e.name, "preset.yaml"))))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** `source` resolved against `cwd`, else against `library` as `<name>` or `<name>@<version>`. */
export function resolveSource(source: string, cwd: string, library: string | null): ResolvedSource {
  const abs = path.resolve(cwd, source);
  let st: fs.Stats | null = null;
  try {
    st = fs.statSync(abs);
  } catch {
    st = null;
  }
  if (st !== null) {
    if (st.isDirectory()) return { ok: true, dir: abs, presetFile: null, library: null };
    const dir = path.dirname(abs);
    const base = path.basename(abs);
    const presetFile = base !== PACKAGE_FILE && !fs.existsSync(path.join(dir, PACKAGE_FILE)) ? base : null;
    return { ok: true, dir, presetFile, library: null };
  }
  return resolveLibrarySource(source, library);
}

/**
 * `source` as `<name>` or `<name>@<version>` in `library`, never as a path: what
 * `nexus transit target provision` installs, so a caller cannot pick the files a target runs.
 */
export function resolveLibrarySource(source: string, library: string | null): ResolvedSource {
  const m = /^([^@/\\]+)(?:@(.+))?$/.exec(source);
  if (m === null || !PACKAGE_NAME.test(m[1])) {
    return { ok: false, message: `${source} is not a file, a folder, or a package name (<name> or <name>@<version>)` };
  }
  const [, name, version] = m;
  if (version !== undefined && !PACKAGE_VERSION.test(version)) {
    return { ok: false, message: `${source}: the version must be MAJOR.MINOR.PATCH, got ${JSON.stringify(version)}` };
  }
  if (library === null) return { ok: false, message: `${source} is not a file or a folder, and ${NO_LIBRARY}` };
  const dir = path.join(library, name);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    const names = libraryNames(library);
    return {
      ok: false,
      message: `${source} is not a file or a folder, and the library ${library} holds no package ${name}; it holds ${names.length === 0 ? "none" : names.join(", ")}`,
    };
  }
  return { ok: true, dir, presetFile: null, library: { name, version: version ?? null } };
}
