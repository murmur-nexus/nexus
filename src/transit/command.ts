// What every `nexus transit` command shares: its io, its refusals, and how it finds the
// board, the preset and the card it was given. `cli.ts` dispatches to the commands, so a
// command imports from here and never from there.

import fs from "node:fs";
import path from "node:path";

import {
  BoardError,
  BoardFileError,
  boardPaths,
  machineFilePath,
  movedOutMessage,
  movedOutNote,
  openBoard,
  readMachineRunning,
  readMovedOut,
  type BoardService,
  type OpenBoardOptions,
} from "./board/index.js";
import { commandActor } from "./actor.js";
import { CARD_ID_PATTERN, LEGACY_ID_PATTERN, type CardRef, type DeclaredCardField } from "./cards/index.js";
import { findWorkspaceRecord } from "./workspace/index.js";
import { PresetLoadError, formatIssue, loadPresetCardFields } from "./preset/index.js";
import type { RunLauncher, RunReportReader } from "./run/index.js";
import { refuse, type RefusalSlot } from "./json.js";
import type { DelivererOptions } from "./subscriptions/index.js";
import type { InterventionDeps } from "./intervene/context.js";
import { defaultHostProbe, type CgroupReader, type HostProbe, type RunningDemand } from "./resources/index.js";
import type { PresetInstallIo } from "./presetPackage/command.js";
import type { PresetNeedsIo } from "./presetPackage/projectRecord.js";
import type { TargetIo } from "./target/io.js";
import { TRANSIT_USAGE_HINT } from "./usage.js";
import { line } from "../util.js";

/** Where `mv`, `retry` and the other interventions record how they ended when they exit 0; null until then. */
export interface InterventionSlot {
  outcome: "done" | "nothing" | "dry-run" | null;
}

export interface TransitCliIo {
  cwd: string;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  /** Epoch ms for the ages `status` prints; default `clock`, else Date.now. */
  now?: () => number;
  /**
   * The board's clock (`OpenBoardOptions.clock`) in every command and driver. Default Date.now.
   */
  clock?: () => number;
  /** Whether a person is at a terminal: attach and resume may draw a screen, and a destructive command may ask; default: stdin and stdout are both terminals. */
  interactive?: boolean;
  /** Asks a yes/no question; default: write it to stdout and read one line from stdin, true only for y or yes. */
  confirm?: (question: string) => Promise<boolean>;
  /** Replaces the interventions' effects outside the board, and the stops reconcile makes, for tests. */
  interventions?: Partial<InterventionDeps>;
  /** The machine capsule count `tick`, `run` and `daemon` share; default `machineFilePath()`. */
  machineFile?: string;
  /** The running nexus version the min_nexus_version check and a package's `requires.nexus` compare; default `buildInfo().version`. For tests. */
  nexusVersion?: string;
  /** Passed to every board this command opens, for tests: the busy policy. */
  boardOptions?: Pick<OpenBoardOptions, "busy">;
  /** The process id driver commits name in board history; default `process.pid`. */
  pid?: number;
  /**
   * What the host rules read (ADR 0018) for tick, run, daemon, status and capacity; default
   * `defaultHostProbe()` (the host, or $NEXUS_TRANSIT_HOST_FACTS). Null turns the host rules off.
   */
  host?: HostProbe | null;
  /** What a driver measures capsule runs with; default `cgroupReader()`. Null measures nothing. */
  cgroups?: CgroupReader | null;
  /** Replaces how `tick`, `run` and `daemon` send to subscribers' doors, for tests; default: A2A, with the token `mur ps` lists. */
  subscriptionDelivery?: Pick<DelivererOptions, "send" | "tokenFor" | "backoffBaseMs">;
  /** Set under `--json`: where a refusal records its code and message (`refuse`). */
  refusal?: RefusalSlot;
  /** Where an intervention that succeeded records what it came to: `target mv` and `target retry` read it. */
  intervention?: InterventionSlot;
  /**
   * Who a command that is not a driver acts as, in place of `<user> via nexus transit <command>`:
   * a named caller such as an operator capsule's tool. One line of non-blank text. Drivers ignore it.
   */
  actor?: string;
  /**
   * Stages a move may not enter, leave forward or pass (`mv`, `add`, and an `event`
   * that would confirm a wait): a board tool grant's `protect:` (ADR 0019). No flag sets it;
   * absent or empty, nothing is protected.
   */
  protectedStages?: readonly string[];
  /** The host name readiness is checked and recorded under (tick, run, daemon, doctor); default `os.hostname()`. */
  hostName?: string;
  /** Where `preset install` finds a `<name>[@<version>]` package, for tests; default: the first `presets/transit/` folder above the running nexus. */
  presetLibrary?: string;
  /** Asks `preset install`'s questions one at a time, resolving with the answer or null at end of input, for tests; default: write the question to stdout and read a line from stdin. */
  ask?: (prompt: string) => Promise<string | null>;
  /** The seams of `preset install`, for tests: `run` runs one artifact install command (`argv` in `cwd`); default: spawn it as the current user. */
  presetInstall?: PresetInstallIo;
  /** The seams of `preset needs --repo`, for tests: the git it runs, its environment and its time limit. */
  presetNeeds?: PresetNeedsIo;
  /** What `prove --live` launches a judge's real capsule with, for tests; default `sdkRunLauncher` with the engine's send timeout. Never used without --live. */
  proveLauncher?: RunLauncher;
  /** What `prove --live` reads a judge's report through, for tests; default `sdkReportReader()`. Never used without --live. */
  proveReports?: RunReportReader;
  /** What `prove --live` on a preset package runs each artifact install with, for tests; default `spawnInstallCommand`. Never used without --live or on a plain preset. */
  proveInstall?: PresetInstallIo;
  /** The seams of `nexus transit target`, for tests: the daemon, readiness, scopes, the operator, a command target's child. */
  target?: TargetIo;
}

export class UsageError extends Error {}

/**
 * Reports a usage error: its one-line reason, then {@link TRANSIT_USAGE_HINT}, on
 * stderr. Returns the usage exit code, 2, for the caller to return.
 */
export function writeUsageError(io: TransitCliIo, message: string): 2 {
  refuse(io, "usage", message);
  line(io.stderr, TRANSIT_USAGE_HINT);
  return 2;
}

/** `--preset` resolved against the working directory, or the project's default preset file. */
export function presetFileFor(io: Pick<TransitCliIo, "cwd">, projectDir: string, presetFlag: string | undefined): string {
  return presetFlag === undefined ? path.join(projectDir, ".nexus", "transit", "preset.yaml") : path.resolve(io.cwd, presetFlag);
}

/** Each note as `          note: <text>`, under the outcome line it belongs to. */
export function noteLines(notes: readonly string[]): string[] {
  return notes.map((note) => `          note: ${note}`);
}

/**
 * `--reason <text>`: the trimmed text, or undefined when the flag was not
 * given. Blank text is a UsageError naming `command`.
 */
export function checkReason(command: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  if (text === "") throw new UsageError(`nexus transit ${command}: --reason needs text`);
  return text;
}

/**
 * How a command that is not a driver commits its board writes: each in its own
 * commit, naming the command and who acted (`commandActor(command, opts.actor)`).
 * `reason` (a command's `--reason`) is stored on every event it writes and
 * added to each commit message.
 */
export function commandHistory(command: string, opts: { actor?: string; reason?: string | null } = {}): NonNullable<OpenBoardOptions["history"]> {
  return { mode: "each-write", action: command, actor: commandActor(command, opts.actor), reason: opts.reason ?? null };
}

/** A `crd_` id, a legacy id or a card number; anything else is a UsageError naming `command`. */
export function parseCardRef(command: string, text: string): CardRef {
  if (CARD_ID_PATTERN.test(text)) return { cardId: text };
  if (LEGACY_ID_PATTERN.test(text)) return { legacyId: text };
  if (/^\d+$/.test(text)) return { number: Number(text) };
  throw new UsageError(`nexus transit ${command}: "${text}" is not a crd_ id, a card number or a legacy id`);
}

/**
 * The preset a command checks card fields against, or where it looked for one.
 * `firstStage` is the preset's first stage, where `add` puts a card given no stage; null with no preset.
 */
export type ImportFieldCheck = { file: string; cardFields: DeclaredCardField[] | null; firstStage: string | null };

/** `fields: checked against the card_fields of <file>`, or that they were not checked and why. */
export function fieldCheckLine(check: ImportFieldCheck): string {
  return check.cardFields === null
    ? `fields: not checked; no preset at ${check.file} (name one with --preset)`
    : `fields: checked against the card_fields of ${check.file}`;
}

/** Why a command's field check could not be made: the reason, and the preset's issues (`formatIssue`), if it loaded broken. */
type FieldCheckRefusal = { message: string; issues: string[] };

/**
 * The card fields `command` checks against: the preset named by --preset, which
 * must exist, else the project's default preset, if there is one. Only the
 * preset's structure is read; `mur` is never run. Prints nothing.
 */
export async function readFieldCheck(
  io: TransitCliIo,
  projectDir: string,
  presetFlag: string | undefined,
  command: string,
): Promise<{ check: ImportFieldCheck } | { refusal: FieldCheckRefusal }> {
  const presetFile = presetFileFor(io, projectDir, presetFlag);
  if (!fs.existsSync(presetFile)) {
    if (presetFlag === undefined) return { check: { file: presetFile, cardFields: null, firstStage: null } };
    return { refusal: { message: `no preset at ${presetFile}; write one there, or name another file with --preset`, issues: [] } };
  }
  try {
    const loaded = await loadPresetCardFields(presetFile);
    return { check: { file: loaded.file, cardFields: loaded.cardFields, firstStage: loaded.firstStage } };
  } catch (err) {
    if (err instanceof PresetLoadError) {
      const nothing = command === "import" ? "nothing was imported" : "nothing was changed";
      return { refusal: { message: `the preset ${presetFile} did not load; ${nothing}`, issues: err.issues.map(formatIssue) } };
    }
    throw err;
  }
}

/**
 * {@link readFieldCheck}, saying on stderr why it cannot be used: each issue,
 * then `nexus transit <command>: <reason>`. Null then.
 */
export async function loadImportFieldCheck(
  io: TransitCliIo,
  projectDir: string,
  presetFlag: string | undefined,
  command = "import",
): Promise<ImportFieldCheck | null> {
  const read = await readFieldCheck(io, projectDir, presetFlag, command);
  if ("check" in read) return read.check;
  for (const issue of read.refusal.issues) line(io.stderr, issue);
  line(io.stderr, `nexus transit ${command}: ${read.refusal.message}`);
  return null;
}

/**
 * Why `projectDir` cannot be a board's project, or null when it can: a card's
 * workspace holds the project's committed `.nexus/transit/` (preset included),
 * so taking it for a project would read a clone as a board or start a second
 * board inside it.
 */
export function workspaceProjectRefusal(projectDir: string): string | null {
  const found = findWorkspaceRecord(projectDir);
  if (found === null) return null;
  return `${projectDir} is card ${found.cardId}'s workspace, not a board's project; run nexus transit from the project whose board made it`;
}

/** The commands that only read the board: on a copy moved out to a backup they run, with a note on stderr. */
const MOVED_OUT_READ_COMMANDS: ReadonlySet<string> = new Set([
  "status",
  "needs",
  "capacity",
  "ls",
  "show",
  "why",
  "deliverables",
  "logs",
  "history",
  "log",
  "cost",
  "subscribers",
  "attach",
  "shell",
]);

/**
 * The project's board, never created, opened for `command`: its writes commit
 * each in its own commit naming the command and who acted, `opts.actor` else
 * `commandActor(command, io.actor)`. `opts.reason` (the command's `--reason`)
 * goes on every event it writes and into each commit message. Null once a
 * missing or unreadable one has been said on stderr.
 *
 * On a copy `board backup --move` moved out (`board/moved-out.json`), a command
 * that writes (any command not in MOVED_OUT_READ_COMMANDS, or `opts.writes`) is
 * refused as `nexus transit <opts.label or command>: <why, naming the backup>`;
 * a read opens, with a note on stderr unless under `--json` (`io.refusal` set,
 * or `opts.json`).
 */
export async function openExistingBoard(
  io: TransitCliIo,
  projectDir: string,
  command: string,
  opts: { reason?: string | null; actor?: string; writes?: boolean; label?: string; json?: boolean } = {},
): Promise<BoardService | null> {
  const refusal = workspaceProjectRefusal(projectDir);
  if (refusal !== null) {
    refuse(io, "workspace-project", `nexus transit: ${refusal}`);
    return null;
  }
  const { contentFile } = boardPaths(projectDir);
  const movedOut = readMovedOut(boardPaths(projectDir));
  if (movedOut !== null) {
    if (opts.writes === true || !MOVED_OUT_READ_COMMANDS.has(command)) {
      refuse(io, "moved-out", `nexus transit ${opts.label ?? command}: ${movedOutMessage(movedOut)}`);
      return null;
    }
    if (io.refusal === undefined && opts.json !== true) line(io.stderr, `note: ${movedOutNote(movedOut)}`);
  }
  try {
    const history = commandHistory(command, { actor: opts.actor ?? io.actor, reason: opts.reason ?? null });
    return await openBoard({ projectDir, mustExist: true, ...io.boardOptions, ...(io.clock === undefined ? {} : { clock: io.clock }), history });
  } catch (err) {
    if (err instanceof BoardFileError && err.reason === "missing" && (err.path === contentFile || err.path === projectDir)) {
      refuse(io, "no-board", `nexus transit: no board in ${projectDir}: ${contentFile} does not exist`);
      return null;
    }
    if (err instanceof BoardError) {
      refuse(io, "board-unreadable", `nexus transit: ${err.message}`);
      return null;
    }
    throw err;
  }
}

/** The host probe a command reads: the test seam's, else the host's own (or $NEXUS_TRANSIT_HOST_FACTS). */
export function hostProbeFor(io: Pick<TransitCliIo, "host">): HostProbe | null {
  return io.host === undefined ? defaultHostProbe() : io.host;
}

/** The machine's running demand, read without creating the machine file; null when it does not exist. */
export function machineRunningFor(io: Pick<TransitCliIo, "machineFile">, now: number): RunningDemand[] | null {
  return readMachineRunning({ file: io.machineFile ?? machineFilePath(), now });
}
