// `nexus transit preset verify [--project <dir>] [--package <source> [--set <name>=<value>]...] [--json]`:
// says whether `.nexus/transit/` still holds the files `preset install` recorded, and with
// `--package`, whether it holds that package as an install would render it for this board. It
// also holds each script of the installed preset to its `purpose` (purpose.ts), and refuses a
// `--package` whose scripts lack one.
// Exits 0 when everything matches, 1 when anything differs, 2 on a usage error, 3 when there
// is nothing to compare with. Read only: it never opens the board, starts mur or writes a
// file, record or temporary folder. `--json` is handled here, not by cli.ts's `runAsJson`,
// because exit 1 still prints the lists.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { errorMessage } from "../../util.js";
import { hostProbeFor, workspaceProjectRefusal, type TransitCliIo } from "../command.js";
import { TRANSIT_USAGE, TRANSIT_USAGE_HINT } from "../usage.js";
import { errorDocument, jsonRequested, writeJson, type TransitErrorCode } from "../json.js";
import { INSTALL_RECORD, installSource, readInstallRecord, readMatchingMachineRecord, readRegularFile, type InstallRecord } from "./files.js";
import { MACHINE_INSTALL_RECORD } from "./machine.js";
import { purposeProblems } from "./purpose.js";
import { parseAssignments, readPackageSource } from "./readSource.js";
import { defaultPresetLibrary } from "./source.js";
import { checkAgainstPackage, checkInstalledFiles, renderForBoard, type InstalledFilesCheck, type PackageCheck } from "./verify.js";

const PREFIX = "nexus transit preset verify";

/** Exit codes of `nexus transit preset verify`. */
export const VERIFY_EXIT = { matches: 0, differs: 1, usage: 2, nothingToCompare: 3 } as const;

/** The one document `nexus transit preset verify --json` prints when it compared. */
export interface PresetVerifyDocument {
  /** `<project>/.nexus/transit`, absolute. */
  transitDir: string;
  /** What the record says was installed: the package's name and version, and the folder it came from on this machine (`installSource`; "" when not recorded). */
  installed: { package: string; version: string | null; source: string };
  /** Whether this machine holds its record (`.preset-install.local.json`), and the machine parameters and files the tracked record names. */
  machine: { recorded: boolean; parameters: string[]; files: string[] };
  files: { same: string[]; changed: string[]; missing: string[]; extra: string[] };
  /** One line per script of the installed preset without a valid `purpose`, in preset order. */
  presetProblems: string[];
  /** With `--package`: the package folder, its name and version, and the four lists; else null. */
  package: { dir: string; name: string; version: string | null; same: string[]; differs: string[]; missing: string[]; notInPackage: string[] } | null;
  matches: boolean;
  /** 0 or 1, the process exit. */
  exitCode: number;
}

class Usage extends Error {}

interface VerifyFlags {
  projectDir: string;
  /** `--package`, as given; null without it. */
  source: string | null;
  sets: Map<string, string>;
}

function parseFlags(args: readonly string[], io: TransitCliIo): VerifyFlags | "help" {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        project: { type: "string" },
        package: { type: "string" },
        set: { type: "string", multiple: true },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    throw new Usage(errorMessage(err));
  }
  const { values, positionals } = parsed;
  if (values.help) return "help";
  if (positionals.length > 0) throw new Usage(`unexpected argument "${positionals[0]}"`);
  const sets = parseAssignments("--set", "<name>=<value>", values.set ?? []);
  if (!sets.ok) throw new Usage(sets.message);
  if (sets.values.size > 0 && values.package === undefined) throw new Usage("--set needs --package: it gives a value to render the package with");
  return { projectDir: path.resolve(io.cwd, values.project ?? "."), source: values.package ?? null, sets: sets.values };
}

function title(name: string, version: string | null): string {
  return version === null ? `${name} with no version` : `${name} ${version}`;
}

function row(word: string, rel: string): string {
  return `  ${word.padEnd(9)} ${rel}`;
}

/** The purpose problems of the preset file at `file`, named `rel`; none when it is not a regular file that reads, which the file list reports. */
function purposeProblemsAt(file: string, rel: string): string[] {
  const bytes = readRegularFile(file);
  return bytes instanceof Buffer ? purposeProblems(bytes.toString("utf8"), rel) : [];
}

/** The last line: `matches: …` or `differs: ` with only the non-zero counts, `purposeless` scripts last. */
function summaryLine(files: InstalledFilesCheck, purposeless: number, pkg: PackageCheck | null, matches: boolean): string {
  if (matches) return `matches: ${files.same.length} files as installed${pkg === null ? "" : " and as in the package"}`;
  const counts = (pairs: [number, string][]) => pairs.filter(([n]) => n > 0).map(([n, w]) => `${n} ${w}`).join(", ");
  const filePart = counts([
    [files.changed.length, "changed"],
    [files.missing.length, "missing"],
    [files.extra.length, "extra"],
  ]);
  const pkgPart =
    pkg === null
      ? ""
      : counts([
          [pkg.differs.length, "differs"],
          [pkg.missing.length, "missing"],
          [pkg.notInPackage.length, "not in package"],
        ]);
  const purposePart = purposeless === 0 ? "" : `${purposeless} ${purposeless === 1 ? "script" : "scripts"} without a purpose`;
  if (pkgPart === "") return `differs: ${[filePart, purposePart].filter((p) => p !== "").join(", ")}`;
  return `differs: ${[filePart, `against the package ${pkgPart}`, purposePart].filter((p) => p !== "").join("; ")}`;
}

/** The line naming the install a clone runs once, when this machine has no record of its machine files. */
export function machineInstallHint(record: InstallRecord, transitDir: string): string {
  const projectDir = path.dirname(path.dirname(transitDir));
  return `this machine has no ${MACHINE_INSTALL_RECORD}, so its machine files are not installed here: run nexus transit preset install ${record.package.name} --project ${projectDir}`;
}

/** The text report, line by line. `source` is `installSource`; `machineRecorded` whether this machine holds its record; `presetProblems` the document's. */
export function formatVerifyText(
  transitDir: string,
  record: InstallRecord,
  files: InstalledFilesCheck,
  pkg: PackageCheck | null,
  matches: boolean,
  opts: { source?: string; machineRecorded?: boolean; presetProblems?: readonly string[] } = {},
): string[] {
  const out: string[] = [];
  const source = opts.source ?? record.source;
  out.push(`${PREFIX}: ${transitDir}, installed from ${title(record.package.name, record.package.version)}${source === "" ? "" : ` (${source})`}`);
  if (opts.machineRecorded === false && record.machineFiles.length > 0) out.push(machineInstallHint(record, transitDir));
  out.push("files");
  for (const rel of files.same) out.push(row("same", rel));
  for (const rel of files.changed) out.push(row("changed", rel));
  for (const rel of files.missing) out.push(row("missing", rel));
  const fresh = new Set(files.freshCopies);
  for (const rel of files.extra) out.push(`${row("extra", rel)}${fresh.has(rel) ? " (the fresh copy preset install wrote beside a changed file)" : ""}`);
  const presetProblems = opts.presetProblems ?? [];
  if (presetProblems.length > 0) {
    out.push("preset");
    for (const p of presetProblems) out.push(row("refused", p));
  }
  if (pkg !== null) {
    out.push(`package ${pkg.dir} (${title(pkg.name, pkg.version)})`);
    for (const rel of pkg.same) out.push(row("same", rel));
    for (const rel of pkg.differs) out.push(row("differs", rel));
    for (const rel of pkg.missing) out.push(row("missing", rel));
    for (const rel of pkg.notInPackage) out.push(`  not in package ${rel}`);
  }
  out.push(summaryLine(files, presetProblems.length, pkg, matches));
  return out;
}

type Refusal = { code: TransitErrorCode; lines: readonly string[]; exit: number };

/** Runs `nexus transit preset verify`. Resolves with the exit code: 0 matches, 1 differs, 2 usage, 3 nothing to compare with. */
export async function runPresetVerifyCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  const json = jsonRequested(args);
  const refuse = ({ code, lines, exit }: Refusal): number => {
    if (json) writeJson(io.stdout, errorDocument(code, lines.join("\n")));
    else {
      for (const l of lines) io.stderr.write(`${PREFIX}: ${l}\n`);
      if (code === "usage") io.stderr.write(`${TRANSIT_USAGE_HINT}\n`);
    }
    return exit;
  };

  let flags: VerifyFlags | "help";
  try {
    flags = parseFlags(args, io);
  } catch (err) {
    if (err instanceof Usage) return refuse({ code: "usage", lines: [err.message], exit: VERIFY_EXIT.usage });
    throw err;
  }
  if (flags === "help") {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }
  const { projectDir, source, sets } = flags;
  const nothing = (code: TransitErrorCode, line: string): number => refuse({ code, lines: [line], exit: VERIFY_EXIT.nothingToCompare });

  const workspace = workspaceProjectRefusal(projectDir);
  if (workspace !== null) return nothing("workspace-project", workspace);
  let projectStat: fs.Stats | null;
  try {
    projectStat = fs.statSync(projectDir);
  } catch {
    projectStat = null;
  }
  if (projectStat === null || !projectStat.isDirectory()) return nothing("no-install-record", `no project folder at ${projectDir}`);

  const transitDir = path.join(projectDir, ".nexus", "transit");
  const recordFile = path.join(transitDir, INSTALL_RECORD);
  let recordPresent = true;
  try {
    fs.lstatSync(recordFile);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    recordPresent = code !== "ENOENT" && code !== "ENOTDIR";
  }
  if (!recordPresent) {
    return nothing(
      "no-install-record",
      `no install record at ${recordFile}: these files were not placed by nexus transit preset install, so there is nothing to compare them with` +
        (source === null ? "" : `, and no recorded values to render ${source} with`),
    );
  }
  const record = readInstallRecord(transitDir);
  if (record === null) return nothing("bad-install-record", `the install record ${recordFile} does not read`);
  const machine = record.legacy ? null : readMatchingMachineRecord(transitDir, record);
  const installedFrom = installSource(transitDir);

  let pkgCheck: PackageCheck | null = null;
  if (source !== null) {
    const read = readPackageSource(source, { cwd: io.cwd, library: io.presetLibrary ?? defaultPresetLibrary(), project: projectDir });
    if (!read.ok) return refuse({ code: "bad-package", lines: read.problems, exit: VERIFY_EXIT.nothingToCompare });
    try {
      const pkg = read.pkg;
      const rendered = await renderForBoard(pkg, record, { sets, projectDir, machine, host: hostProbeFor(io) });
      const purposes = purposeProblemsAt(path.join(pkg.dir, ...pkg.preset.split("/")), pkg.preset);
      if (!rendered.ok || purposes.length > 0) {
        return refuse({ code: "bad-package", lines: [...(rendered.ok ? [] : rendered.problems), ...purposes], exit: VERIFY_EXIT.nothingToCompare });
      }
      // A packed preset is named by its archive: its files were read from a folder that is gone once this returns.
      pkgCheck = { ...checkAgainstPackage(transitDir, record, rendered.files, pkg, machine), dir: read.archive ?? pkg.dir };
    } finally {
      read.release();
    }
  }
  const files = checkInstalledFiles(transitDir, record, machine);
  const presetProblems = purposeProblemsAt(path.join(transitDir, record.preset), record.preset);

  const matches =
    files.changed.length === 0 &&
    files.missing.length === 0 &&
    files.extra.length === 0 &&
    presetProblems.length === 0 &&
    (pkgCheck === null || (pkgCheck.differs.length === 0 && pkgCheck.missing.length === 0 && pkgCheck.notInPackage.length === 0));
  const exitCode = matches ? VERIFY_EXIT.matches : VERIFY_EXIT.differs;

  if (json) {
    const doc: PresetVerifyDocument = {
      transitDir,
      installed: { package: record.package.name, version: record.package.version, source: installedFrom },
      machine: { recorded: machine !== null, parameters: record.machineParameters, files: record.machineFiles },
      files: { same: files.same, changed: files.changed, missing: files.missing, extra: files.extra },
      presetProblems,
      package:
        pkgCheck === null
          ? null
          : { dir: pkgCheck.dir, name: pkgCheck.name, version: pkgCheck.version, same: pkgCheck.same, differs: pkgCheck.differs, missing: pkgCheck.missing, notInPackage: pkgCheck.notInPackage },
      matches,
      exitCode,
    };
    writeJson(io.stdout, doc);
  } else {
    for (const l of formatVerifyText(transitDir, record, files, pkgCheck, matches, { source: installedFrom, machineRecorded: machine !== null, presetProblems })) io.stdout.write(`${l}\n`);
  }
  return exitCode;
}
