// `nexus transit preset install <source>`: installs a preset package into a project's
// `.nexus/transit/`. It reads and checks the package and the versions it needs
// (requires.ts), resolves every parameter's value and
// the variable each declared credential is read from (`--credential`, the recorded one,
// the default), renders every file in memory, keeps those `conditional_files` places under
// the values, and loads them from a temporary folder; only then does it write anything: the
// folders `create: true` asks for, the files (never over one a person changed), and the two
// records. A recorded file the values now leave out is deleted when it is exactly as the last
// install wrote it. Then it pins the artifacts each
// capsule names, loads the installed preset, reports readiness as `doctor` does, warns
// where a bound capsule's tool-report cannot file a kind its stage produces, and prints
// what is left to do, a `mur config set` line for each credential not set among it. The
// value of a `type: path` parameter belongs to this machine: the preset file keeps its
// placeholder, the other files holding one are machine files (machine.ts), and git is told
// to leave them and `.preset-install.local.json` out (`.git/info/exclude`). So does an
// `auto` value, worked out on this host at every install (auto.ts): the tracked record keeps
// `auto`, the machine record the number, and every file using it is a machine file. A
// credential's value is never read into output, the record or a file; whether it is set
// comes from `checkCredential`, which returns no value. Neither a credential nor a kind
// gap changes the exit code. It never opens the board, starts a daemon or writes a
// credential. cli.ts loads this module only for `preset`.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { parseArgs } from "node:util";

import { columns, errorMessage, line } from "../../util.js";
import { hostProbeFor, writeUsageError, type TransitCliIo } from "../command.js";
import { defaultHostProbe, type HostProbe } from "../resources/host.js";
import { autoHostOf, autoParameters, autoValuesFor, type WorkedOut } from "./auto.js";
import { TRANSIT_USAGE } from "../usage.js";
import { buildInfo } from "../../buildInfo.js";
import { checkCredential } from "../../preflight.js";
import { failureLine } from "../failureLine.js";
import { installPlan } from "../host/install.js";
import { checkReportKinds, formatIssue, loadPreset, presetFileReferences, PresetLoadError, type Executor, type KindAddress, type Preset, type ReportKindCheck } from "../preset/index.js";
import { boundCapsules, checkReadiness, formatDoctorText, shownPath, type BoundCapsule } from "../readiness/index.js";
import { formatNotPlaced, leftOutReferenceProblems, selectedCredentials, withRosterMembers, type NamedReference, type NotPlaced } from "./conditional.js";
import { credentialSetCommand, credentialSourceLabel, resolveCredentials, type ResolvedCredential } from "./credentials.js";
import { formatPlaceOutcome, INSTALL_RECORD, installSource, placePackageFiles, readInstallRecord, readMatchingMachineRecord, type InstallRecord, type PackageFile, type PlaceOutcome } from "./files.js";
import { excludeMachineFiles, ignoredByGit, untrackLines, type MachineExclude } from "./machine.js";
import { DEFAULT_PRESET_FILE, type PresetPackage } from "./manifest.js";
import { projectFolderRefusal, recordRefusal } from "./projectRecord.js";
import { parseAssignments, readPackageSource } from "./readSource.js";
import { requirementProblems, rosterMurRequirement } from "./requires.js";
import { defaultPresetLibrary } from "./source.js";
import { isInside as inside, machineParameters, outsideProblem, packageFileProblems, referencesOutside, referenceWhere as where, rosterSourcesOutside, renderPackageLayout, selectLayout, typedValues } from "./render.js";
import { fillLine, type SubstitutionValue } from "./substitute.js";
import { displayText, resolveValues, sourceLabel, type ParameterValue, type ResolvedValue, type ValueSource } from "./values.js";
import { compareVersions, packageTitle } from "./version.js";

const PREFIX = "nexus transit preset install";
const NOTHING_WRITTEN = "nothing was written";

/** What `presetInstall.run` resolves with for one command. */
export interface PresetInstallRunResult {
  exit: number | null;
  stdout: string;
  stderr: string;
}

/** The seams of `nexus transit preset install`, for tests. */
export interface PresetInstallIo {
  /** Runs one artifact install command, `argv` in `cwd`, as the current user; default: spawn it. */
  run?(argv: string[], cwd?: string): Promise<PresetInstallRunResult>;
  /** The environment a credential's variable is looked up in, after `~/.murmur/config.yaml`; default: process.env. */
  env?: NodeJS.ProcessEnv;
  /** The home folder whose `.murmur/config.yaml` `credentials:` is looked in first; default: os.homedir(). */
  home?: string;
}

/** Spawns `argv` in `cwd` and collects its output; a command that cannot start resolves with exit null. */
export function spawnInstallCommand(argv: string[], cwd?: string): Promise<PresetInstallRunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (r: PresetInstallRunResult) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (err) => done({ exit: null, stdout, stderr: `${stderr}${stderr === "" || stderr.endsWith("\n") ? "" : "\n"}${err.message}` }));
    child.on("close", (code) => done({ exit: code, stdout, stderr }));
  });
}

/** One question at a time on stdout, answers read from stdin as lines; null at end of input. */
function stdinAsker(stdout: NodeJS.WritableStream): { ask: (prompt: string) => Promise<string | null>; close: () => void } {
  let rl: readline.Interface | null = null;
  const lines: string[] = [];
  const waiters: ((answer: string | null) => void)[] = [];
  let closed = false;
  const open = () => {
    if (rl !== null) return;
    rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on("line", (l) => {
      const w = waiters.shift();
      if (w !== undefined) w(l);
      else lines.push(l);
    });
    rl.on("close", () => {
      closed = true;
      for (const w of waiters.splice(0)) w(null);
    });
  };
  return {
    ask: (prompt) => {
      stdout.write(prompt);
      open();
      if (lines.length > 0) return Promise.resolve(lines.shift()!);
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => waiters.push(resolve));
    },
    close: () => rl?.close(),
  };
}

interface Flags {
  source: string;
  projectDir: string;
  sets: Map<string, string>;
  /** `--credential <name>=<VARIABLE>`, by name. */
  credentials: Map<string, string>;
  yes: boolean;
  noInstall: boolean;
}

class Usage extends Error {}

function parseFlags(args: readonly string[], io: TransitCliIo): Flags | "help" {
  const { values, positionals } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: true,
    options: {
      project: { type: "string" },
      set: { type: "string", multiple: true },
      credential: { type: "string", multiple: true },
      yes: { type: "boolean" },
      "no-install": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return "help";
  if (positionals.length === 0) throw new Usage(`${PREFIX}: name the package: a folder, a file in it, or <name>[@<version>]`);
  if (positionals.length > 1) throw new Usage(`${PREFIX}: unexpected argument "${positionals[1]}"`);
  const sets = parseAssignments("--set", "<name>=<value>", values.set ?? []);
  if (!sets.ok) throw new Usage(`${PREFIX}: ${sets.message}`);
  const credentials = parseAssignments("--credential", "<name>=<VARIABLE>", values.credential ?? []);
  if (!credentials.ok) throw new Usage(`${PREFIX}: ${credentials.message}`);
  return {
    source: positionals[0],
    projectDir: path.resolve(io.cwd, values.project ?? "."),
    sets: sets.values,
    credentials: credentials.values,
    yes: values.yes === true,
    noInstall: values["no-install"] === true,
  };
}

/** `nexus transit preset <subcommand>`. */
export async function runPresetCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "--help" || sub === "-h") {
    if (sub === undefined) return writeUsageError(io, "nexus transit preset: name a subcommand: install, verify, needs or pack");
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }
  if (sub === "verify") return (await import("./verifyCommand.js")).runPresetVerifyCommand(rest, io);
  if (sub === "needs") return (await import("./needsCommand.js")).runPresetNeedsCommand(rest, io);
  if (sub === "pack") return (await import("./packCommand.js")).runPresetPackCommand(rest, io);
  if (sub !== "install") return writeUsageError(io, `nexus transit preset: unknown subcommand "${sub}"; subcommands: install, verify, needs, pack`);
  let flags: Flags | "help";
  try {
    flags = parseFlags(rest, io);
  } catch (err) {
    return writeUsageError(io, err instanceof Usage ? err.message : `${PREFIX}: ${errorMessage(err)}`);
  }
  if (flags === "help") {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }
  // Asks only at a terminal and without --yes; otherwise every parameter without a value takes its default.
  const interactive = !flags.yes && (io.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true));
  const stdin = interactive && io.ask === undefined ? stdinAsker(io.stdout) : null;
  const ask = !interactive ? null : (io.ask ?? stdin!.ask);
  try {
    return await install(flags, io, ask);
  } finally {
    stdin?.close();
  }
}

/** The package's preset file as written; null when it cannot be read (the file check says why). */
function readPresetSource(pkg: PresetPackage): string | null {
  try {
    return fs.readFileSync(path.join(pkg.dir, ...pkg.preset.split("/")), "utf8");
  } catch {
    return null;
  }
}

function modeText(mode: PresetInstallMode): string {
  return mode.kind === "first" ? "first install" : mode.kind === "upgrade" ? `upgrade from ${mode.from}` : "reinstall";
}

/** Every roster executor in `preset`, with its stage and track. */
function rosterExecutors(preset: Preset): { stage: string; track: string | null; executor: Executor }[] {
  const out: { stage: string; track: string | null; executor: Executor }[] = [];
  for (const s of preset.stages) {
    if (s.work.kind === "single") out.push({ stage: s.name, track: null, executor: s.work.executor });
    else if (s.work.kind === "tracks") for (const t of s.work.tracks) out.push({ stage: s.name, track: t.name, executor: t.executor });
  }
  return out;
}

/**
 * Writes the render into a fresh temporary folder and loads its preset there. Null when
 * it loads with every named path inside the folder; else the lines to print. A file the
 * preset names that a `conditional_files` entry in `notPlaced` leaves out is refused with
 * the condition and the `--set` that places it, before loading. The folder is removed in
 * every case.
 */
async function checkRender(
  pkg: PresetPackage,
  files: readonly PackageFile[],
  notPlaced: readonly NotPlaced[],
  inspect?: (preset: Preset, dir: string) => void,
): Promise<string[] | null> {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-install-")));
  try {
    for (const f of files) {
      const target = path.join(tmp, ...f.rel.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, f.bytes);
    }
    const presetFile = path.join(tmp, ...pkg.preset.split("/"));
    const rendered = files.find((f) => f.rel === pkg.preset);
    if (rendered === undefined) return [`the preset file ${pkg.preset} is not in the package ${pkg.dir}`];
    const outside = referencesOutside(rendered.bytes.toString("utf8"), presetFile, tmp).map((r) => outsideProblem(where(r.stage, r.track), r.field, r.abs, tmp, pkg.dir));
    if (outside.length > 0) return outside;
    const sourcesOutside = rosterSourcesOutside(rendered.bytes.toString("utf8"), presetFile, tmp);
    if (sourcesOutside.length > 0) return sourcesOutside;
    const named: NamedReference[] = presetFileReferences(rendered.bytes.toString("utf8"), { file: presetFile, baseDir: path.dirname(presetFile) })
      .filter((r) => inside(tmp, r.abs))
      .map((r) => ({ stage: r.stage, track: r.track, field: r.field, rel: path.relative(tmp, r.abs).split(path.sep).join("/") }));
    const texts = new Map(files.map((f) => [f.rel, f]));
    const leftOut = leftOutReferenceProblems(withRosterMembers(named, (rel) => texts.get(rel)?.bytes.toString("utf8") ?? null), notPlaced);
    if (leftOut.length > 0) return leftOut;
    let preset: Preset;
    try {
      preset = (await loadPreset(presetFile)).preset;
    } catch (err) {
      if (err instanceof PresetLoadError) {
        return [...err.issues.map((i) => formatIssue({ ...i, file: path.join(pkg.dir, path.relative(tmp, i.file)) })), `the preset ${pkg.preset} does not load once its parameters are filled in`];
      }
      throw err;
    }
    const problems: string[] = [];
    for (const { stage, track, executor } of rosterExecutors(preset)) {
      if (executor.type !== "roster") continue;
      const at = where(stage, track);
      const r = executor.roster;
      if (!inside(tmp, r.dir)) problems.push(outsideProblem(at, "roster", r.dir, tmp, pkg.dir));
      if (!inside(tmp, executor.template.path)) problems.push(outsideProblem(at, "template", executor.template.path, tmp, pkg.dir));
    }
    if (problems.length > 0) return problems;
    inspect?.(preset, tmp);
    return null;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** How a failed install's `detail` starts when its command did not start; the reason follows. */
export const DID_NOT_START = "it did not start: ";

function lastLine(text: string): string | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  return lines.length === 0 ? null : lines[lines.length - 1];
}

/** How an install relates to the record already in `.nexus/transit/`. */
export type PresetInstallMode = { kind: "first" } | { kind: "upgrade"; from: string } | { kind: "reinstall" };

/** What `installPresetPackage` installs, and the seams it runs through. */
export interface PresetInstallInput {
  /** A folder, a file in it, `<name>[@<version>]`, a packed `<file>.mur.zip` or a stored `<scope>/<name>@<version>`; with `namesOnly`, only `<name>[@<version>]` or `<scope>/<name>@<version>`. */
  source: string;
  /** Take `source` as a name, never a path: from the library, or from the user's mur store alone (`target provision`). Default false. */
  namesOnly?: boolean;
  projectDir: string;
  /** What a relative `source` resolves against. */
  cwd: string;
  /** Where a `<name>[@<version>]` package is found; null when there is no library. */
  library: string | null;
  /** `--set` values by name. */
  sets: ReadonlyMap<string, string>;
  /** `--credential` variables by credential name. Default: none. */
  credentials?: ReadonlyMap<string, string>;
  /** The environment a credential's variable is looked up in, after `~/.murmur/config.yaml`. Default: process.env. */
  credentialEnv?: NodeJS.ProcessEnv;
  /** The home folder whose `.murmur/config.yaml` `credentials:` is looked in first. Default: os.homedir(). */
  credentialHome?: string;
  /** The home folder `~` in a path parameter expands against, recorded as the record's `home`. Default: os.homedir(). */
  home?: string;
  /** `--no-install`: pin no artifacts. */
  noInstall: boolean;
  /** Asks for a value with neither a --set nor a recorded value; null asks nothing (defaults, else a refusal). */
  ask: ((prompt: string) => Promise<string | null>) | null;
  /** Where a wrong answer is reported before asking again. */
  answers: NodeJS.WritableStream;
  /** Runs one artifact install command. */
  run: (argv: string[], cwd?: string) => Promise<PresetInstallRunResult>;
  /** The host readiness is recorded under. */
  hostName: string;
  /** The running nexus version a package's `requires.nexus` is compared with. Default: `buildInfo().version`. */
  nexusVersion?: string;
  /** Check readiness as `doctor` does once installed. Default true. */
  readiness?: boolean;
  /**
   * Called with the rendered preset, loaded from a temporary folder (`dir`) that holds the
   * render, before anything is written. A throw propagates, and nothing is written.
   */
  inspect?: (preset: Preset, dir: string) => void;
  /**
   * The host an `auto` value is worked out on, read once and only when some value is
   * `auto`. Undefined: `defaultHostProbe()`; null: no host, so each `auto` takes its
   * parameter's `default`. A probe that throws refuses the install.
   */
  host?: HostProbe | null;
}

/** One capsule's artifact pins. */
export interface PresetInstallArtifact {
  /** The capsule's `BoundCapsule.key`. */
  key: string;
  label: string;
  /** The install command as words (`mur install --frozen`, …), or why there is none. */
  what: string;
  status: "done" | "failed" | "to-do" | "skipped";
  /**
   * For failed: `errorLine` when there is one; else `it did not start: <reason>` (the last
   * stderr line, or `no reason given`) when the command did not start; else `it exited <exit>
   * and printed no error line`. For to-do: why it cannot be pinned here. Else null.
   */
  detail: string | null;
  /** For failed: the argv of the command that failed. Else null. */
  command: string[] | null;
  /** For failed: the folder that command ran in; null when it ran where nexus runs. */
  cwd: string | null;
  /** For failed: each `E-…`/`W-…` code mur's output names, in order. Else empty. */
  codes: string[];
  /** For failed: the registry scopes mur said are not allowed (E-REG-018). Else empty. */
  refusedScopes: string[];
  /** For failed: the failing command's output line that says what failed (`failureLine`), or null when it printed none. Else null. */
  errorLine: string | null;
  /** For failed: the failing command's exit code, or null when it did not start. Else null. */
  exit: number | null;
}

/** What `installPresetPackage` did, as data. */
export interface PresetInstallOutcome {
  /** False when it refused (nothing was written), when a file was blocked, an artifact failed, the preset did not load, or a capsule is not ready. */
  ok: boolean;
  /** The refusal's problems, when nothing was written; else null. */
  refused: string[] | null;
  /** The lines the command prints on stderr, in order. */
  stderr: string[];
  mode: PresetInstallMode | null;
  package: { name: string; version: string | null } | null;
  /** The installed preset file, absolute; null on a refusal. */
  presetFile: string | null;
  /**
   * Each value's name and where it came from. `value` is there only for a recorded value of a
   * parameter that is not a `path`; a value from anywhere else is never in the outcome.
   */
  parameters: { name: string; source: ValueSource["kind"]; value?: ParameterValue }[];
  files: PlaceOutcome[];
  /** Each `conditional_files` entry whose condition does not hold, in `package.yaml` order. */
  notPlaced: NotPlaced[];
  artifacts: PresetInstallArtifact[];
  /** Why the installed preset did not load, and its warnings. */
  loadProblems: string[];
  /** Each declared credential: its variable, whether it is set, and the `mur config set` line when it is not. Never a value. */
  credentials: PresetInstallCredential[];
  /** The package's after_install lines, filled in, then credential lines, kind fixes and readiness fixes. They may hold parameter values. */
  afterInstall: string[];
  /** What belongs to this machine alone, and what git was told; null on a refusal. */
  machine: PresetInstallMachine | null;
}

/** The machine side of an install: values of `type: path` parameters and the files that hold them. */
export interface PresetInstallMachine {
  /** The machine parameters, sorted. */
  parameters: string[];
  /** The machine files, relative to `.nexus/transit/`, sorted. */
  files: string[];
  /** The `.git/info/exclude` lines this install added. */
  excluded: string[];
  /** The machine paths git already tracks, relative to the project, sorted. */
  tracked: string[];
  /** `repo`, `not-a-repo`, or `failed` (one warning line was printed). */
  git: MachineExclude["git"];
}

/** One credential a package declares, as `installPresetPackage` found it. Never a value. */
export interface PresetInstallCredential {
  name: string;
  /** The variable mur resolves it from. */
  variable: string;
  set: boolean;
  /** When not set: the `mur config set` line the command prints under "left to do". Its description may hold parameter values. Else null. */
  command: string | null;
}

/** Every mur diagnostic code in `text`, in order, once each. */
function diagnosticCodes(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b([EW]-[A-Z]+(?:-[A-Z]+)?-\d{3})\b/g)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/** The scopes an E-REG-018 refusal names (`the scope 'acme' is not allowed`). */
function refusedScopes(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/the scope '([^']+)' is not allowed/g)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/** The line that follows a failed install whose output names refused registry scopes; null when it names none. */
export function scopeHint(scopes: readonly string[]): string | null {
  if (scopes.length === 0) return null;
  const names = scopes.map((s) => `'${s}'`).join(", ");
  return `${scopes.length === 1 ? "the scope" : "the scopes"} ${names} ${scopes.length === 1 ? "is" : "are"} not allowed on this host: mur config scopes shows which file sets registry.scopes.allow`;
}

/**
 * Pins one capsule's artifacts: `to-do` when no install command can run for it here
 * (`installPlan` says why), else its plan's commands through `run`, in order, stopping at
 * the first that exits non-zero (`failed`, with the output line that says what failed, the
 * exit code, and the codes and refused scopes its output names), or `done`.
 */
export async function pinCapsuleArtifacts(capsule: BoundCapsule, run: PresetInstallInput["run"]): Promise<PresetInstallArtifact> {
  const base = { key: capsule.key, label: capsule.label };
  const plan = installPlan(capsule);
  if (typeof plan === "string") return { ...base, what: plan, status: "to-do", detail: plan, command: null, cwd: null, codes: [], refusedScopes: [], errorLine: null, exit: null };
  for (const cmd of plan.commands) {
    const r = await run([...cmd.argv], cmd.cwd);
    if (r.exit !== 0) {
      const errorLine = failureLine(r.stderr, r.stdout);
      const detail = errorLine ?? (r.exit === null ? `${DID_NOT_START}${lastLine(r.stderr) ?? "no reason given"}` : `it exited ${r.exit} and printed no error line`);
      const output = `${r.stderr}\n${r.stdout}`;
      return { ...base, what: plan.what, status: "failed", detail, command: [...cmd.argv], cwd: cmd.cwd ?? null, codes: diagnosticCodes(output), refusedScopes: refusedScopes(output), errorLine, exit: r.exit };
    }
  }
  return { ...base, what: plan.what, status: "done", detail: null, command: null, cwd: null, codes: [], refusedScopes: [], errorLine: null, exit: null };
}

/**
 * Installs a preset package into `<projectDir>/.nexus/transit/`: the work of `nexus transit
 * preset install`. Every line the command prints on stdout goes to `sink`, in order; the
 * lines it prints on stderr are the outcome's `stderr`.
 */
export async function installPresetPackage(input: PresetInstallInput, sink: (line: string) => void): Promise<PresetInstallOutcome> {
  // A packed preset's files are read from a temporary folder, removed however the install ends.
  const opened: { release(): void }[] = [];
  try {
    return await installOpened(input, sink, opened);
  } finally {
    for (const o of opened) o.release();
  }
}

async function installOpened(input: PresetInstallInput, sink: (line: string) => void, opened: { release(): void }[]): Promise<PresetInstallOutcome> {
  const outcome: PresetInstallOutcome = {
    ok: false,
    refused: null,
    stderr: [],
    mode: null,
    package: null,
    presetFile: null,
    parameters: [],
    files: [],
    notPlaced: [],
    artifacts: [],
    loadProblems: [],
    credentials: [],
    afterInstall: [],
    machine: null,
  };
  const refused = (problems: readonly string[]): PresetInstallOutcome => {
    outcome.refused = [...problems];
    outcome.stderr.push(...problems.map((p) => `${PREFIX}: ${p}`), NOTHING_WRITTEN);
    return outcome;
  };
  const { projectDir } = input;
  const noProject = projectFolderRefusal(projectDir);
  if (noProject !== null) return refused([noProject]);
  const transitDir = path.join(projectDir, ".nexus", "transit");

  // 1. The package, its source, and the record.
  const source = readPackageSource(input.source, { cwd: input.cwd, library: input.library, namesOnly: input.namesOnly === true, project: projectDir, home: input.home });
  if (!source.ok) return refused(source.problems);
  opened.push(source);
  const pkg = source.pkg;
  outcome.package = { name: pkg.name, version: pkg.version };
  const previous = readInstallRecord(transitDir);
  let mode: PresetInstallMode = { kind: "first" };
  if (previous !== null) {
    const refusal = recordRefusal(pkg, previous, { installedIn: transitDir, recordFile: path.join(transitDir, INSTALL_RECORD) });
    if (refusal?.kind === "other-package") return refused([refusal.message]);
    if (refusal !== null) {
      outcome.refused = [refusal.message];
      outcome.stderr.push(`${PREFIX}: ${refusal.message}. ${NOTHING_WRITTEN}`);
      return outcome;
    }
    const was = previous.package.version;
    mode = was !== null && pkg.version !== null && compareVersions(pkg.version, was) > 0 ? { kind: "upgrade", from: was } : { kind: "reinstall" };
  }
  outcome.mode = mode;
  const unmet = await requirementProblems(pkg, { nexusVersion: input.nexusVersion ?? buildInfo().version });
  if (unmet.length > 0) return refused(unmet);
  const presetSource = readPresetSource(pkg);
  const rosterMur = presetSource === null ? [] : rosterMurRequirement(pkg, presetSource);
  if (rosterMur.length > 0) return refused(rosterMur);
  const listed = packageFileProblems(pkg);
  if (listed.problems.length > 0) return refused(listed.problems);
  const declared = new Set(pkg.parameters.map((p) => p.name));

  sink(`${PREFIX}: ${packageTitle(pkg.name, pkg.version)} into ${transitDir} (${modeText(mode)})`);

  // 2. Every value: the tracked record's project values, with this machine's own on top.
  // A legacy record holds the machine values too; a fresh clone has none for this machine.
  const previousMachine = readMatchingMachineRecord(transitDir, previous);
  const recorded = { ...(previous?.values ?? {}), ...(previousMachine?.values ?? {}) };
  const machineNames = machineParameters(pkg);
  const machineSet = new Set(machineNames);
  const home = input.home ?? os.homedir();
  const resolution = await resolveValues(pkg.parameters, {
    sets: input.sets,
    recorded,
    recordedHome: previousMachine?.home ?? previous?.home ?? null,
    ask: input.ask,
    out: input.answers,
    projectDir,
    home,
  });
  if (resolution.problems.length > 0) return refused(resolution.problems);
  const forgotten = Object.keys(recorded).filter((k) => !declared.has(k)).sort();

  // 2b. The variable of every credential: --credential, the recorded one, the default. Never asked, never a value.
  const recordedCredentials = previous?.credentials ?? {};
  const credentialResolution = resolveCredentials(pkg.credentials, { flags: input.credentials ?? new Map(), recorded: recordedCredentials });
  if (credentialResolution.problems.length > 0) return refused(credentialResolution.problems);
  const credentials = credentialResolution.credentials;
  const credentialMap = new Map(credentials.map((c) => [c.name, c.variable]));
  const declaredCredentials = new Set(pkg.credentials.map((c) => c.name));
  const forgottenCredentials = Object.keys(recordedCredentials).filter((k) => !declaredCredentials.has(k)).sort();

  // 2c. Every `auto` value worked out on this host, afresh on every install. The host is
  // read only when some value is `auto`.
  const autoNames = autoParameters(pkg, resolution.values);
  let worked: Map<string, WorkedOut>;
  try {
    worked = autoValuesFor(pkg, listed.files, resolution.values, credentialMap, () => {
      const probe = input.host === undefined ? defaultHostProbe() : input.host;
      return probe === null ? null : autoHostOf(probe.read());
    });
  } catch (err) {
    return refused([errorMessage(err)]);
  }
  const typed = typedValues(pkg, resolution.values, worked);
  // An `auto` value belongs to this machine, like a path: every file using one is a machine file.
  const layoutMachine = new Set([...machineNames, ...autoNames]);

  // 3. Every file, in memory: the tracked form and the machine files. Only the files
  // conditional_files places under these values go any further.
  const rendered = renderPackageLayout(listed.files, typed, credentialMap, { presetRel: pkg.preset, machine: layoutMachine });
  if (rendered.problems.length > 0) return refused(rendered.problems);
  const selection = selectLayout(pkg, rendered, resolution.values);
  const layout = selection.layout;

  // 4. The full render loads, from a temporary folder, with every path inside it.
  const renderCheck = await checkRender(pkg, layout.full, selection.notPlaced, input.inspect);
  if (renderCheck !== null) return refused(renderCheck);

  outcome.parameters = resolution.values.map((v) => ({
    name: v.name,
    source: v.source.kind,
    ...(v.source.kind === "recorded" && !machineSet.has(v.name) ? { value: v.value } : {}),
  }));
  for (const l of parameterLines(resolution.values, forgotten, machineSet, worked)) sink(l);
  const credentialEnv = input.credentialEnv ?? process.env;
  const credentialHome = input.credentialHome ?? os.homedir();
  // Every credential renders; only those the values select are reported, checked and left to do.
  const selected = new Set(selectedCredentials(pkg.credentials, new Map(resolution.values.map((v) => [v.name, v.value]))).map((c) => c.name));
  const reported = credentials.filter((c) => selected.has(c.name));
  const credentialSet = new Map(reported.map((c) => [c.name, checkCredential(c.variable, { env: credentialEnv, home: credentialHome }).ok]));
  if (reported.length > 0 || forgottenCredentials.length > 0) for (const l of credentialLines(reported, credentialSet, forgottenCredentials)) sink(l);

  // 5. Folders, files, record.
  sink("files");
  for (const v of resolution.values) {
    if (v.create !== null && !fs.existsSync(v.create)) {
      fs.mkdirSync(v.create, { recursive: true });
      sink(`  created   ${v.create}`);
    }
  }
  const values: InstallRecord["values"] = {};
  const machineValues: InstallRecord["values"] = {};
  for (const v of resolution.values) (machineSet.has(v.name) ? machineValues : values)[v.name] = v.value;
  const recordCredentials: InstallRecord["credentials"] = {};
  for (const c of credentials) recordCredentials[c.name] = c.variable;
  const outcomes = placePackageFiles(
    transitDir,
    layout,
    { package: { name: pkg.name, version: pkg.version }, preset: pkg.preset, values, credentials: recordCredentials, machineParameters: machineNames },
    { source: source.archive ?? pkg.dir, home, values: machineValues, auto: Object.fromEntries([...worked].map(([name, w]) => [name, w.value])) },
    { tracked: previous, machine: previousMachine },
    selection.leftOut,
    ignoredByGit(projectDir, layout.tracked.map((f) => f.rel)),
  );
  outcome.files = outcomes;
  outcome.notPlaced = selection.notPlaced;
  for (const o of outcomes) sink(`  ${formatPlaceOutcome(o)}`);
  for (const n of selection.notPlaced) sink(`  ${formatNotPlaced(n)}`);
  if (previous === null && outcomes.some((o) => o.action === "kept")) {
    sink("  no record of an earlier install: every file that differs from the package was kept");
  }
  let failed = outcomes.some((o) => o.action === "blocked");

  // 5b. Git: the machine files and the machine record stay out of it.
  const machineFiles = layout.machine.map((f) => f.rel).sort();
  const exclude = excludeMachineFiles(projectDir, machineFiles);
  outcome.machine = { parameters: [...machineNames].sort(), files: machineFiles, excluded: exclude.excluded, tracked: exclude.tracked, git: exclude.git };
  for (const l of gitLines(exclude, projectDir)) sink(l);

  // 6–7. Artifacts and readiness, on the preset as installed.
  const presetFile = path.join(transitDir, ...pkg.preset.split("/"));
  outcome.presetFile = presetFile;
  let installed: Preset | null = null;
  const loadLines: string[] = [];
  try {
    const loaded = await loadPreset(presetFile);
    installed = loaded.preset;
    for (const w of loaded.warnings) loadLines.push(`warning: ${formatIssue(w)}`);
  } catch (err) {
    if (!(err instanceof PresetLoadError)) throw err;
    for (const issue of err.issues) loadLines.push(formatIssue(issue));
    loadLines.push(`the installed preset ${presetFile} did not load`);
  }
  outcome.loadProblems = [...loadLines];

  sink("artifacts");
  if (installed === null) {
    sink("  skipped: the installed preset did not load");
  } else if (input.noInstall) {
    sink("  skipped (--no-install): install the listed capsule artifacts with mur install before running the board");
    for (const capsule of boundCapsules(installed, projectDir)) {
      outcome.artifacts.push({ key: capsule.key, label: capsule.label, what: "--no-install", status: "skipped", detail: null, command: null, cwd: null, codes: [], refusedScopes: [], errorLine: null, exit: null });
    }
  } else {
    const capsules = boundCapsules(installed, projectDir);
    if (capsules.length === 0) sink("  nothing to install: no stage or track runs a capsule");
    for (const capsule of capsules) {
      const a = await pinCapsuleArtifacts(capsule, input.run);
      if (a.status === "to-do") sink(`  to do     ${a.label}: ${a.what}`);
      else if (a.status === "done") sink(`  done      ${a.label}: ${a.what}`);
      else {
        failed = true;
        sink(`  failed    ${a.label}: ${a.what}: ${a.detail}`);
        const hint = scopeHint(a.refusedScopes);
        if (hint !== null) sink(`            ${hint}`);
      }
      outcome.artifacts.push(a);
    }
  }

  // The kinds check: warnings and left-to-do lines only; it never changes the exit code.
  const kinds = installed === null ? null : formatReportKinds(checkReportKinds(installed), projectDir);
  const kindFixes = kinds?.fixes ?? [];
  const fixes: string[] = [];
  if (input.readiness !== false) {
    sink("readiness");
    for (const l of loadLines) sink(`  ${l}`);
    for (const l of kinds?.lines ?? []) sink(`  ${l}`);
    if (installed === null) failed = true;
    else {
      const report = await checkReadiness(installed, { projectDir, rerun: `nexus transit doctor --project ${projectDir}`, host: input.hostName });
      if (report.kind === "mur-refused") {
        failed = true;
        for (const l of report.lines) sink(`  ${l}`);
      } else {
        for (const l of formatDoctorText(report)) sink(`  ${l}`);
        for (const a of report.addresses) {
          if (a.verdict !== "ready") failed = true;
          for (const f of a.errors) if (!fixes.includes(f.fix)) fixes.push(f.fix);
        }
      }
    }
  } else if (installed === null) failed = true;

  // 8. What is left.
  sink("left to do");
  outcome.credentials = reported.map((c) => {
    const set = credentialSet.get(c.name) === true;
    const command = set ? null : credentialSetCommand(c.name, c.variable, c.description === null ? null : fillLine(c.description, typed, credentialMap));
    return { name: c.name, variable: c.variable, set, command };
  });
  const credentialCommands = outcome.credentials.flatMap((c) => (c.command === null ? [] : [c.command]));
  const todo = [...untrackLines(projectDir, exclude.tracked, pkg.name), ...pkg.afterInstall.map((l) => fillLine(l, typed, credentialMap)), ...credentialCommands, ...kindFixes, ...fixes];
  if (pkg.preset !== DEFAULT_PRESET_FILE) {
    todo.push(`the drivers read .nexus/transit/preset.yaml by default: give them --preset .nexus/transit/${pkg.preset}`);
  }
  outcome.afterInstall = todo;
  if (todo.length === 0) sink("  nothing");
  for (const t of todo) sink(`  - ${t}`);
  outcome.ok = !failed;
  return outcome;
}

/**
 * The credentials the package installed in `transitDir` declares, checked as an install
 * checks them: each one's variable from the install record, whether it is set (never its
 * value), and the `mur config set` line when it is not. The descriptions come from the
 * package folder the record names, filled with the recorded values; when that folder no
 * longer reads, the recorded variables stand alone, with no description. Empty with no record.
 */
export function installedCredentials(transitDir: string, opts: { env?: NodeJS.ProcessEnv; home?: string } = {}): PresetInstallCredential[] {
  const record = readInstallRecord(transitDir);
  if (record === null) return [];
  const source = installSource(transitDir);
  const local = readMatchingMachineRecord(transitDir, record);
  let pkg: PresetPackage | null = null;
  if (source !== "") {
    try {
      const read = readPackageSource(source, { cwd: transitDir, library: null, home: opts.home });
      if (read.ok) {
        pkg = read.pkg;
        read.release();
      }
    } catch {
      pkg = null;
    }
  }
  if (pkg !== null && pkg.name !== record.package.name) pkg = null;
  const recordedValues = new Map(Object.entries({ ...record.values, ...(local?.values ?? {}) }));
  const declared: { name: string; description: string | null }[] =
    pkg === null
      ? Object.keys(record.credentials).sort().map((name) => ({ name, description: null }))
      : selectedCredentials(pkg.credentials, recordedValues).map((c) => ({ name: c.name, description: c.description }));
  const typed = new Map<string, SubstitutionValue>();
  for (const [name, value] of Object.entries({ ...record.values, ...(local?.values ?? {}) })) typed.set(name, { value, type: pkg?.parameters.find((p) => p.name === name)?.type ?? "text" });
  const variables = new Map<string, string>();
  for (const c of pkg?.credentials ?? []) variables.set(c.name, record.credentials[c.name] ?? c.default);
  for (const [name, variable] of Object.entries(record.credentials)) if (!variables.has(name)) variables.set(name, variable);
  const out: PresetInstallCredential[] = [];
  for (const c of declared) {
    const variable = variables.get(c.name);
    if (variable === undefined) continue;
    const set = checkCredential(variable, { env: opts.env ?? process.env, home: opts.home ?? os.homedir() }).ok;
    const command = set ? null : credentialSetCommand(c.name, variable, c.description === null ? null : fillLine(c.description, typed, variables));
    out.push({ name: c.name, variable, set, command });
  }
  return out;
}

async function install(flags: Flags, io: TransitCliIo, ask: ((prompt: string) => Promise<string | null>) | null): Promise<number> {
  const outcome = await installPresetPackage(
    {
      source: flags.source,
      projectDir: flags.projectDir,
      cwd: io.cwd,
      library: io.presetLibrary ?? defaultPresetLibrary(),
      sets: flags.sets,
      credentials: flags.credentials,
      credentialEnv: io.presetInstall?.env ?? process.env,
      credentialHome: io.presetInstall?.home ?? os.homedir(),
      noInstall: flags.noInstall,
      ask,
      answers: io.stdout,
      run: io.presetInstall?.run ?? spawnInstallCommand,
      hostName: io.hostName ?? os.hostname(),
      nexusVersion: io.nexusVersion,
      host: hostProbeFor(io),
    },
    (text) => line(io.stdout, text),
  );
  for (const l of outcome.stderr) line(io.stderr, l);
  return outcome.ok ? 0 : 1;
}

/** How a machine value is marked in the parameters list, after its source: it is kept on this machine alone. */
const THIS_MACHINE = "this machine";

/** How an `auto` value is listed: what it was worked out as on this host. */
export function autoValueText(w: WorkedOut): string {
  if (w.rule === "cpu") return "auto, no limit";
  if (w.from === "host") return `auto, ${w.value} from the host`;
  return `auto, ${w.value}, the default: this host gives no memory figure`;
}

function parameterLines(values: readonly ResolvedValue[], forgotten: readonly string[], machine: ReadonlySet<string>, auto: ReadonlyMap<string, WorkedOut>): string[] {
  const out = ["parameters"];
  if (values.length === 0 && forgotten.length === 0) out.push("  none");
  const label = (v: ResolvedValue) => (machine.has(v.name) || auto.has(v.name) ? `${sourceLabel(v.source)} · ${THIS_MACHINE}` : sourceLabel(v.source));
  const text = (v: ResolvedValue) => {
    const w = auto.get(v.name);
    return w === undefined ? displayText(v.value) : autoValueText(w);
  };
  for (const row of columns(values.map((v) => [v.name, text(v), label(v)]))) out.push(`  ${row}`);
  for (const name of forgotten) out.push(`  forgotten ${name} (this version no longer declares it)`);
  return out;
}

/** The `git` section: the exclude lines added, the machine paths git already tracks, or why nothing was excluded. */
function gitLines(e: MachineExclude, projectDir: string): string[] {
  const out = ["git"];
  if (e.git === "not-a-repo") {
    out.push(`  not a git repository: ${projectDir}; nothing excluded (keep .nexus/transit/.preset-install.local.json and the machine files out of version control yourself)`);
    return out;
  }
  for (const l of e.excluded) out.push(`  excluded  ${l}`);
  if (e.git === "failed") {
    out.push(`  warning: ${e.warning ?? "git failed"}; ${e.excluded.length === 0 ? "nothing excluded" : "the lines above were excluded"}`);
    return out;
  }
  if (e.excluded.length === 0) out.push(`  nothing to exclude: ${e.excludeFile ?? "the exclude file"} already holds every line`);
  for (const t of e.tracked) out.push(`  tracked   ${t} (git tracks this machine file; see left to do)`);
  return out;
}

function credentialLines(credentials: readonly ResolvedCredential[], set: ReadonlyMap<string, boolean>, forgotten: readonly string[]): string[] {
  const out = ["credentials"];
  const rows = credentials.map((c) => [c.name, c.variable, credentialSourceLabel(c.source), set.get(c.name) === true ? "set" : "not set"]);
  for (const row of columns(rows)) out.push(`  ${row}`);
  for (const name of forgotten) out.push(`  forgotten ${name} (this version no longer declares it)`);
  return out;
}

function addressesText(addresses: readonly KindAddress[]): string {
  return addresses.map((a) => where(a.stage, a.track)).join("; ");
}

/**
 * The kinds check as `readiness` lines (one warning per manifest and kind, one unchecked
 * line per capsule bound by name or roster) and one left-to-do fix per manifest, in the
 * order each manifest is first seen.
 */
function formatReportKinds(check: ReportKindCheck, projectDir: string): { lines: string[]; fixes: string[] } {
  const lines: string[] = [];
  const byManifest = new Map<string, { why: ReportKindCheck["gaps"][number]["why"]; kinds: string[] }>();
  for (const g of check.gaps) {
    const shown = shownPath(g.manifest, projectDir);
    const why =
      g.why.kind === "listed"
        ? `its tool-report lists deliverables.kinds ${g.why.kinds.join(", ")}, so a report naming ${g.kind} is refused`
        : g.why.kind === "no-report-tool"
          ? "it declares no tool-report artifact"
          : "its tool-report's deliverables.kinds is not a list of kind names, which tool-report refuses as config_invalid";
    lines.push(`warning: manifest ${shown} cannot file deliverable kind ${JSON.stringify(g.kind)} (produced by ${addressesText(g.addresses)}): ${why}`);
    const entry = byManifest.get(shown) ?? { why: g.why, kinds: [] };
    if (!entry.kinds.includes(g.kind)) entry.kinds.push(g.kind);
    byManifest.set(shown, entry);
  }
  for (const u of check.unchecked) {
    const named = u.form === "installed" ? `capsule ${u.capsule}` : `roster ${shownPath(u.capsule, projectDir)}`;
    lines.push(`unchecked: ${named} (${addressesText(u.addresses)}): transit reads tool-report kinds from a manifest file only`);
  }
  const fixes: string[] = [];
  for (const [shown, { why, kinds }] of byManifest) {
    if (why.kind === "listed") fixes.push(`add ${kinds.join(", ")} to deliverables.kinds in the tool-report entry of ${shown}`);
    else if (why.kind === "no-report-tool") fixes.push(`add a murmur/tool-report artifact to ${shown}`);
    else fixes.push(`fix deliverables.kinds in the tool-report entry of ${shown}: a list of kind names, ${kinds.join(", ")} among them`);
  }
  return { lines, fixes };
}
