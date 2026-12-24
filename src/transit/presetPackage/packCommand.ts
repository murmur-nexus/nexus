// `nexus transit preset pack <source> [--out <dir>]`: packs a preset package into one artifact,
// `<out>/<name>-<version>.mur.zip`. nexus owns the preset format, so nexus
// packs it; mur stores and installs the archive without reading anything but its root
// `murmur.yaml`. `package.yaml` is the source of truth: the root `murmur.yaml` and
// `murmur-summary.json` are made from the package's files (summary.ts), and every package file
// goes in at its relative path, executable bits kept. The same package gives the same bytes. A
// package that cannot be one artifact, or whose preset has a script without a valid `purpose`,
// is refused with every problem, and nothing is written.
// Exits 0 packed, 1 refused, 2 on a usage error.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { errorMessage, line } from "../../util.js";
import { writeAtomically } from "../cards/atomicWrite.js";
import { writeUsageError, type TransitCliIo } from "../command.js";
import { TRANSIT_USAGE } from "../usage.js";
import { ARCHIVE_SUFFIX, archiveName } from "./archive.js";
import { sha256 } from "./files.js";
import { PACKAGE_FILE } from "./manifest.js";
import { readPackageSource, STORE_REFERENCE } from "./readSource.js";
import { purposeProblems } from "./purpose.js";
import { packageFileProblems } from "./render.js";
import { defaultPresetLibrary } from "./source.js";
import { ARTIFACT_MANIFEST, presetArtifactManifest, presetSummary, SUMMARY_FILE } from "./summary.js";
import { writeZip, type ZipEntry } from "./zip.js";

const PREFIX = "nexus transit preset pack";
/** The name every packed preset starts with. */
export const PRESET_NAME_PREFIX = "preset-";
/** mur's longest artifact name. */
const MAX_ARTIFACT_NAME = 100;

/** Why mur refuses `name` as an artifact name, else null: its `artifact_name_format_error`. */
export function artifactNameProblem(name: string): string | null {
  if (name === "") return "must not be empty";
  if ([...name].length > MAX_ARTIFACT_NAME) return `must be at most ${MAX_ARTIFACT_NAME} characters`;
  const bad = [...name].find((c) => !/[a-z0-9-]/.test(c));
  if (bad !== undefined) return `may contain only lowercase letters, digits and '-' (found ${JSON.stringify(bad)})`;
  if (name.startsWith("-") || name.endsWith("-")) return "must not start or end with '-'";
  return null;
}

class Usage extends Error {}

function parseFlags(args: readonly string[], io: TransitCliIo): { source: string; out: string } | "help" {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], strict: true, allowPositionals: true, options: { out: { type: "string" }, help: { type: "boolean", short: "h" } } });
  } catch (err) {
    throw new Usage(errorMessage(err));
  }
  const { values, positionals } = parsed;
  if (values.help) return "help";
  if (positionals.length === 0) throw new Usage("name the package: a folder or <name>[@<version>]");
  if (positionals.length > 1) throw new Usage(`unexpected argument "${positionals[1]}"`);
  const source = positionals[0];
  const abs = path.resolve(io.cwd, source);
  if (source.endsWith(ARCHIVE_SUFFIX)) throw new Usage(`${source} is a packed preset already; pack takes a package folder or <name>[@<version>]`);
  if (!fs.existsSync(abs) && STORE_REFERENCE.test(source)) throw new Usage(`${source} is a store reference; pack takes a package folder or <name>[@<version>]`);
  const out = path.resolve(io.cwd, values.out ?? ".");
  let st: fs.Stats | null = null;
  try {
    st = fs.statSync(out);
  } catch {
    st = null;
  }
  if (st === null || !st.isDirectory()) throw new Usage(`--out ${out} is not a folder`);
  return { source, out };
}

/** Runs `nexus transit preset pack`. Resolves with the exit code: 0 packed, 1 refused, 2 usage. */
export async function runPresetPackCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  let flags: { source: string; out: string } | "help";
  try {
    flags = parseFlags(args, io);
  } catch (err) {
    if (err instanceof Usage) return writeUsageError(io, `${PREFIX}: ${err.message}`);
    throw err;
  }
  if (flags === "help") {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }
  const refuse = (problems: readonly string[]): number => {
    for (const p of problems) line(io.stderr, `${PREFIX}: ${p}`);
    line(io.stderr, "nothing was written");
    return 1;
  };

  const read = readPackageSource(flags.source, { cwd: io.cwd, library: io.presetLibrary ?? defaultPresetLibrary() });
  if (!read.ok) return refuse(read.problems);
  const { pkg } = read;
  const problems: string[] = [];
  const add = (p: string) => {
    if (!problems.includes(p)) problems.push(p);
  };
  if (!pkg.hasManifest) return refuse([`${pkg.dir} has no ${PACKAGE_FILE}; only a preset package (a folder with a ${PACKAGE_FILE}) packs`]);
  if (pkg.version === null) add(`${PACKAGE_FILE}: version is required to pack`);
  if (!pkg.name.startsWith(PRESET_NAME_PREFIX)) add(`${PACKAGE_FILE}: name: ${pkg.name} does not start with ${PRESET_NAME_PREFIX}; a packed preset is named ${PRESET_NAME_PREFIX}<name>`);
  const nameProblem = artifactNameProblem(pkg.name);
  if (nameProblem !== null) add(`${PACKAGE_FILE}: name: ${pkg.name} ${nameProblem}, by mur's artifact name rule`);
  for (const generated of [ARTIFACT_MANIFEST, SUMMARY_FILE]) {
    if (fs.existsSync(path.join(pkg.dir, generated))) add(`${generated}: the package holds a root ${generated}; pack makes it from ${PACKAGE_FILE}, so a package may not hold one`);
  }
  const listed = packageFileProblems(pkg);
  for (const p of listed.problems) add(p);
  const files = listed.files.filter((f) => f.rel !== ARTIFACT_MANIFEST && f.rel !== SUMMARY_FILE);
  const packageYaml = fs.readFileSync(path.join(pkg.dir, PACKAGE_FILE));
  const summary = presetSummary(new Map([[PACKAGE_FILE, packageYaml], ...files.map((f) => [f.rel, f.bytes] as [string, Buffer])]));
  if (!summary.ok) for (const p of summary.problems) add(p);
  const preset = files.find((f) => f.rel === pkg.preset);
  if (preset !== undefined) for (const p of purposeProblems(preset.bytes.toString("utf8"), pkg.preset)) add(p);
  if (problems.length > 0 || !summary.ok) return refuse(problems);

  const packageExecutable = (fs.statSync(path.join(pkg.dir, PACKAGE_FILE)).mode & 0o111) !== 0;
  const entries: ZipEntry[] = [
    { name: ARTIFACT_MANIFEST, bytes: Buffer.from(presetArtifactManifest(pkg), "utf8"), executable: false },
    { name: SUMMARY_FILE, bytes: Buffer.from(summary.text, "utf8"), executable: false },
    { name: PACKAGE_FILE, bytes: packageYaml, executable: packageExecutable },
    ...files.map((f) => ({ name: f.rel, bytes: f.bytes, executable: f.executable })),
  ];
  let archive: Buffer;
  try {
    archive = writeZip(entries);
  } catch (err) {
    return refuse([errorMessage(err)]);
  }
  const name = archiveName(pkg.name, pkg.version!);
  const file = writeAtomically(flags.out, name, archive);
  line(io.stdout, `packed ${pkg.name} ${pkg.version}`);
  line(io.stdout, `  ${file}`);
  line(io.stdout, `  ${sha256(archive)}  ${entries.length} files`);
  return 0;
}
