import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";

import {
  BoardError,
  boardPaths,
  movedOutMessage,
  readMovedOut,
  machineFilePath,
  openBoard,
  openMachineBudget,
  type MachineCapsuleBudget,
  type BoardService,
} from "./board/index.js";
import { driverActor } from "./actor.js";
import {
  cardsDir,
  collectCardFiles,
  formatCardFileProblem,
  importCardFiles,
  startCardWatcher,
  type CardRef,
  type FileOutcome,
  type WatchReport,
} from "./cards/index.js";
import { PresetLoadError, formatIssue, loadPreset, type Preset } from "./preset/index.js";
import {
  DEFAULT_INTERVAL_SECS,
  DriverLockHeldError,
  acquireDriverLock,
  addToTotals,
  createGarbageCollector,
  createTickEngine,
  daemonIdFor,
  formatEntry,
  formatGcLine,
  formatQuiet,
  formatStopped,
  presetDigest,
  presetReloader,
  runDaemon,
  runOnce,
  runUntilQuiet,
  type DriverLock,
  type InFlightRun,
  type TickEngine,
  type TickReport,
  type TickTotals,
} from "./run/index.js";
import {
  UsageError,
  checkReason,
  fieldCheckLine,
  commandHistory,
  loadImportFieldCheck,
  noteLines,
  openExistingBoard,
  parseCardRef,
  presetFileFor,
  workspaceProjectRefusal,
  writeUsageError,
  type ImportFieldCheck,
  type TransitCliIo,
} from "./command.js";
import { errorMessage, line } from "../util.js";
import { CARD_COMMANDS, COMMANDS, INTERVENTION_COMMANDS, TRANSIT_USAGE, type CardCommand, type InterventionCommand } from "./usage.js";
import { errorDocument, jsonRequested, refuse, writeJson, type RefusalSlot } from "./json.js";
import { formatStatus, loadStatus, statusJson } from "./statusView.js";
import { createNotifier } from "./notify.js";
import { createDeliverer, createSubscriptionFeed, type Deliverer } from "./subscriptions/index.js";
import { cgroupReader, defaultHostProbe } from "./resources/index.js";
import { nexusVersionRefusal, nexusVersionReloadRefusal } from "./run/nexusVersionCheck.js";
import { buildInfo } from "../buildInfo.js";
import { checkReadiness, createReadinessGate } from "./readiness/index.js";
import type { DaemonTriggers } from "../triggers/daemon.js";

// `nexus transit import`: card files into a project's board.
// `nexus transit tick|run|daemon`: run cards through the project's preset.
// `nexus transit status`: what needs a person, with the command for each (./needs.ts); then the
// operators' items, the admission waits and the running cards.
// `nexus transit needs`: the needs list alone (./needsCommand.ts, loaded on demand).
// `nexus transit attach|resume`: talk to the agent behind one card; their bodies live in
// ./session/commands.ts, loaded only for those commands.
// `nexus transit ls|show|deliverables|logs|shell`: look at cards.
// `nexus transit cost`: what capsule runs spent (./trace/command.ts, loaded on demand).
// `nexus transit retry|rerun|stop|park|resolve|archive|delete|mv|restart`:
// move and intervene on one card (./intervene/commands.ts, loaded on demand).
// `nexus transit event`: tell the board an outside event happened to a card (./domainEvent.ts,
// loaded on demand).
// `nexus transit serve`: the board tool for one board, on 127.0.0.1, its verbs granted in a
// capsule's manifest (./boardTool/serve.ts, loaded on demand).
// `nexus transit operator init`: write a ready operator capsule for the board into
// .nexus/transit/operators/<name>/, starting nothing (./operator/command.ts, loaded on demand).
// `nexus transit add|edit|dep`: create a card and change its authored state without a card
// file, through the importer's own checks (./authorCommand.ts, loaded on demand).
// `nexus transit preset install`: install a preset package into .nexus/transit/, its parameters
// filled in, its artifacts pinned, its readiness reported (./presetPackage/command.ts, loaded on demand);
// `preset verify`: compare a board's files with that install; `preset needs`: what a package needs, as JSON.
// `nexus transit prove`: run a preset's own test project and canary cards on a throwaway board
// and report what they exercised (./prove/command.ts, loaded on demand).
// `nexus transit target provision|status|teardown`: a board on a named target, this host or a
// predefined remote one, made, read and removed by a caller that holds no credentials, each verb
// printing one JSON document (./target/command.ts, loaded on demand).
// `nexus transit doctor`: whether each capsule the preset binds can start on this host, as
// `mur doctor --json` says; `nexus transit why`: the one reason that holds a card
// (./readiness/doctorCommand.ts and ./readiness/whyCommand.ts, loaded on demand).
// src/index.ts loads this module only for `nexus transit`, so the board's
// binding and the TOML parser stay off the TUI's path.

const DRIVER_COMMANDS = ["tick", "run", "daemon"] as const;
type DriverCommand = (typeof DRIVER_COMMANDS)[number];

function outcomeLines(outcome: FileOutcome): { out: string[]; err: string[] } {
  switch (outcome.kind) {
    case "created":
      return { out: [`created   card ${outcome.number}  ${outcome.cardId}  ${outcome.path}`, ...noteLines(outcome.notes)], err: [] };
    case "updated":
      return {
        out: [
          `updated   card ${outcome.number}  ${outcome.cardId}  ${outcome.path}  (${outcome.changed.join(", ")})`,
          ...noteLines(outcome.notes),
        ],
        err: [],
      };
    case "unchanged":
      return { out: [`unchanged card ${outcome.number}  ${outcome.cardId}  ${outcome.path}`, ...noteLines(outcome.notes)], err: [] };
    case "refused":
      return { out: [], err: [`refused   ${formatCardFileProblem(outcome.problem)}`] };
  }
}

interface Tally {
  created: number;
  updated: number;
  unchanged: number;
  refused: number;
}

function printOutcomes(io: TransitCliIo, outcomes: FileOutcome[], tally: Tally, listUnchanged = true): void {
  for (const outcome of outcomes) {
    tally[outcome.kind]++;
    if (outcome.kind === "unchanged" && !listUnchanged) continue;
    const { out, err } = outcomeLines(outcome);
    for (const text of out) line(io.stdout, text);
    for (const text of err) line(io.stderr, text);
  }
}

function summary(tally: Tally): string {
  return `import: ${tally.created} created, ${tally.updated} updated, ${tally.unchanged} unchanged, ${tally.refused} refused`;
}

/** Paths inside the project are written into events relative to it. */
function projectRelative(projectDir: string): (p: string) => string {
  return (p) => {
    const rel = path.relative(projectDir, p);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : p;
  };
}

async function runImport(
  io: TransitCliIo,
  board: BoardService,
  projectDir: string,
  paths: string[],
  check: ImportFieldCheck,
): Promise<number> {
  const eventPath = projectRelative(projectDir);
  let targets = paths.map((p) => path.resolve(io.cwd, p));
  if (targets.length === 0) {
    const dir = cardsDir(projectDir);
    if (!fs.existsSync(dir)) {
      line(io.stdout, `no card files in ${dir}`);
      return 0;
    }
    targets = [dir];
  }
  const collected = await collectCardFiles(targets);
  const tally: Tally = { created: 0, updated: 0, unchanged: 0, refused: 0 };
  printOutcomes(
    io,
    collected.problems.map((problem) => ({ kind: "refused", path: problem.path, problem })),
    tally,
  );
  let failed = false;
  try {
    const cardFields = check.cardFields ?? undefined;
    printOutcomes(io, (await importCardFiles(board, collected.inputs, { eventPath, cardFields })).outcomes, tally);
  } catch (err) {
    line(io.stderr, `nexus transit: ${errorMessage(err)}`);
    failed = true;
  }
  line(io.stdout, fieldCheckLine(check));
  line(io.stdout, summary(tally));
  return failed || tally.refused > 0 ? 1 : 0;
}

async function runWatch(io: TransitCliIo, board: BoardService, projectDir: string, check: ImportFieldCheck): Promise<number> {
  let started = false;
  let stop: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  const onSignal = () => stop();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const printReport = (report: WatchReport) => {
    printOutcomes(io, report.outcomes, { created: 0, updated: 0, unchanged: 0, refused: 0 });
    for (const a of report.archived) line(io.stdout, `archived  card ${a.number}  ${a.cardId}  ${a.path}  (file removed)`);
  };
  try {
    const watcher = await startCardWatcher({
      board,
      dir: cardsDir(projectDir),
      eventPath: projectRelative(projectDir),
      cardFields: check.cardFields ?? undefined,
      onReport: (report) => {
        if (started) printReport(report);
      },
      onError: (err) => line(io.stderr, `nexus transit: ${errorMessage(err)}`),
    });
    started = true;
    const first = watcher.firstReport;
    const tally: Tally = { created: 0, updated: 0, unchanged: first.unchanged, refused: 0 };
    printOutcomes(io, first.outcomes, tally, false);
    for (const a of first.archived) line(io.stdout, `archived  card ${a.number}  ${a.cardId}  ${a.path}  (file removed)`);
    line(io.stdout, fieldCheckLine(check));
    line(io.stdout, summary(tally));
    line(io.stdout, `watching ${watcher.dir} (Ctrl-C to stop)`);
    await stopped;
    await watcher.close();
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

/**
 * Prints each report's entries: a `waiting` or `unready` line only when its reason changed, a `skipped` line once per process.
 * `close` prints the closing line: `stopped … since it started` when a signal stopped the command, else `quiet …`.
 */
function reportPrinter(io: TransitCliIo): { report(report: TickReport): void; close(stopped: boolean): void } {
  const totals: TickTotals = {};
  const waiting = new Map<string, string>();
  const skipped = new Set<string>();
  return {
    report(report) {
      addToTotals(totals, report);
      for (const entry of report.entries) {
        if (entry.kind === "waiting" || entry.kind === "fetch-waiting" || entry.kind === "push-waiting" || entry.kind === "unready") {
          // A host-rule wait's numbers change every pass; it prints again only when its ceiling does.
          const ceiling = entry.kind === "waiting" ? entry.wait.ceiling : undefined;
          const key =
            ceiling === "memory" || ceiling === "cpu" || ceiling === "spacing"
              ? `capacity:${ceiling}`
              : entry.kind === "unready"
                ? `unready:${entry.address}:${entry.capsule}:${entry.verdict}:${entry.reason}`
                : entry.reason;
          if (waiting.get(entry.cardId) === key) continue;
          waiting.set(entry.cardId, key);
        } else if (entry.kind === "skipped") {
          const key = `${entry.cardId}\n${entry.reason}`;
          if (skipped.has(key)) continue;
          skipped.add(key);
        } else if (entry.kind !== "warning" && entry.kind !== "notified" && entry.kind !== "subscriber") {
          waiting.delete(entry.cardId);
        }
        line(io.stdout, formatEntry(entry));
      }
    },
    close(stopped) {
      line(io.stdout, stopped ? formatStopped(totals) : formatQuiet(totals));
    },
  };
}

/** `--max-capsules`: `auto` (no count ceiling, as absent) or a positive integer. */
function maxCapsulesFlag(command: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "auto") return undefined;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) {
    throw new UsageError(`nexus transit ${command}: --max-capsules must be a positive integer or auto, got "${raw}"`);
  }
  return n;
}

function positiveInt(command: string, flag: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) {
    throw new UsageError(`nexus transit ${command}: --${flag} must be a positive integer, got "${raw}"`);
  }
  return n;
}

/**
 * The preset `nexus transit <command>` runs with: `--preset`, or the project's default
 * file. Null once a missing or broken preset has been said on stderr. Each warning goes
 * to stderr as `warning: …`, or into `warnings` when the caller passes it, for a command
 * whose screen would hide stderr.
 */
async function loadCommandPreset(
  command: string,
  io: TransitCliIo,
  projectDir: string,
  presetFlag: string | undefined,
  warnings?: string[],
): Promise<Preset | null> {
  const presetFile = presetFileFor(io, projectDir, presetFlag);
  if (!fs.existsSync(presetFile)) {
    line(io.stderr, `nexus transit ${command}: no preset at ${presetFile}; write one there, or name another file with --preset`);
    return null;
  }
  try {
    const loaded = await loadPreset(presetFile);
    for (const warning of loaded.warnings) {
      const text = `warning: ${formatIssue(warning)}`;
      if (warnings === undefined) line(io.stderr, text);
      else warnings.push(text);
    }
    return loaded.preset;
  } catch (err) {
    if (err instanceof PresetLoadError) {
      for (const issue of err.issues) line(io.stderr, formatIssue(issue));
      line(io.stderr, `nexus transit ${command}: the preset ${presetFile} did not load`);
      return null;
    }
    throw err;
  }
}

/** What a driver's first Ctrl-C prints: that nothing was in flight, or the runs it waits for, by card number then address. */
export function formatStopNotice(runs: readonly Pick<InFlightRun, "number" | "address">[]): string {
  if (runs.length === 0) return "stopped: no runs were in flight";
  const list = [...runs]
    .sort((a, b) => a.number - b.number || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
    .map((run) => `card ${run.number} at ${run.address}`)
    .join(", ");
  const n = runs.length;
  return `stopping: waiting for ${n} run${n === 1 ? "" : "s"}: ${list} (Ctrl-C again to leave them running)`;
}

/** `nexus transit tick|run|daemon`. */
async function runDriver(command: DriverCommand, args: string[], io: TransitCliIo): Promise<number> {
  let values: { project?: string; preset?: string; "max-capsules"?: string; interval?: string; reason?: string; help?: boolean };
  let maxCapsules: number | undefined;
  let intervalSecs: number;
  let reason: string | undefined;
  try {
    values = parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: {
        project: { type: "string" },
        preset: { type: "string" },
        "max-capsules": { type: "string" },
        interval: { type: "string" },
        // A daemon's writes are the board's own flow for its whole life: a reason given
        // at its start would label all of them, so it takes none.
        ...(command === "daemon" ? {} : { reason: { type: "string" as const } }),
        help: { type: "boolean", short: "h" },
      },
    }).values as typeof values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    reason = checkReason(command, values.reason);
    if (command === "tick" && values.interval !== undefined) {
      throw new UsageError("nexus transit tick: --interval applies to run and daemon; tick makes one pass");
    }
    maxCapsules = maxCapsulesFlag(command, values["max-capsules"]);
    intervalSecs = positiveInt(command, "interval", values.interval) ?? DEFAULT_INTERVAL_SECS;
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `nexus transit ${command}: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const refusal = workspaceProjectRefusal(projectDir);
  if (refusal !== null) {
    line(io.stderr, `nexus transit ${command}: ${refusal}`);
    return 1;
  }
  // A copy moved out to a backup is never driven: before the preset, mur or the board.
  const movedOut = readMovedOut(boardPaths(projectDir));
  if (movedOut !== null) {
    line(io.stderr, `nexus transit ${command}: ${movedOutMessage(movedOut)}`);
    return 1;
  }
  const presetFile = presetFileFor(io, projectDir, values.preset);
  // Taken before the load, so an edit racing it is seen by the daemon's first check.
  const seen = presetDigest(presetFile);
  const preset = await loadCommandPreset(command, io, projectDir, values.preset);
  if (preset === null) return 1;

  // The board's min_nexus_version, before any mur is run or the board is opened.
  const nexusVersion = io.nexusVersion ?? buildInfo().version;
  const tooOld = nexusVersionRefusal(preset, nexusVersion, command);
  if (tooOld !== null) {
    line(io.stderr, tooOld);
    return 1;
  }

  // Readiness on this host, checked before the board is opened. A mur that cannot run
  // capsule stages at all refuses the start; a capsule mur doctor does not call ready
  // holds only its own stages, once the board is open.
  const rerun = ["nexus", "transit", command, ...args].join(" ");
  const hostName = io.hostName ?? os.hostname();
  const readiness = await checkReadiness(preset, { projectDir, rerun, host: hostName });
  if (readiness.kind === "mur-refused") {
    for (const text of readiness.lines) line(io.stderr, text);
    return 1;
  }

  // A driver's writes gather in the working set and commit once per tick and drain.
  const daemonId = daemonIdFor(projectDir);
  let board: BoardService;
  try {
    board = await openBoard({
      projectDir,
      ...io.boardOptions,
      ...(io.clock === undefined ? {} : { clock: io.clock }),
      history: { mode: "deferred", action: "tick", actor: driverActor(command, daemonId, io.pid ?? process.pid), reason: reason ?? null },
    });
  } catch (err) {
    if (err instanceof BoardError) {
      line(io.stderr, `nexus transit ${command}: ${err.message}`);
      return 1;
    }
    throw err;
  }

  let lock: DriverLock | null = null;
  let machine: MachineCapsuleBudget | null = null;
  let engine: TickEngine | null = null;
  let deliverer: Deliverer | null = null;
  let triggers: DaemonTriggers | null = null;
  const stop = new AbortController();
  let signals = 0;
  // True once a first signal's notice said nothing was in flight.
  let noticedNone = false;
  // True once the daemon took up an edited preset that needs a newer nexus: it drains and exits 1.
  let outdated = false;
  const onSignal = () => {
    signals++;
    if (signals > 1) {
      // Detached runs carry on until the next driver stops them and stalls their cards.
      lock?.release();
      process.exit(130);
    }
    engine?.stopDispatching();
    const runs = engine?.inFlight() ?? [];
    noticedNone = runs.length === 0;
    line(io.stderr, formatStopNotice(runs));
    stop.abort();
  };
  try {
    try {
      lock = acquireDriverLock(board, { command, daemonId });
    } catch (err) {
      if (err instanceof DriverLockHeldError) {
        line(io.stderr, `nexus transit ${command}: ${err.message}`);
        return 1;
      }
      throw err;
    }
    // Every driver registers its board and claims under the machine lock, so a
    // capped driver elsewhere counts this one's capsules; only a capped one refuses.
    const machineFile = io.machineFile ?? machineFilePath();
    // Memory and CPU admit by what the host can carry; the count ceiling is on top.
    const host = io.host === undefined ? defaultHostProbe() : io.host;
    const cgroups = io.cgroups === undefined ? cgroupReader() : io.cgroups;
    try {
      machine = await openMachineBudget({ file: machineFile, daemonId, maxConcurrentCapsules: maxCapsules ?? null, host });
      await machine.attach(board);
    } catch (err) {
      await machine?.close();
      machine = null;
      if (maxCapsules !== undefined) {
        line(io.stderr, `nexus transit ${command}: cannot open the machine capsule count ${machineFile}: ${errorMessage(err)}`);
        return 1;
      }
      line(
        io.stderr,
        `warning: the machine capsule count ${machineFile} could not be opened (${errorMessage(err)}); ` +
          "other drivers' --max-capsules will not count this driver's capsules",
      );
    }
    const reloader = command === "daemon" ? presetReloader({ file: presetFile, seen }) : null;
    const reloads = {
      // Declining (false) keeps the preset in force and the "reloaded from" line unsaid
      // (applyPresetCheck).
      usePreset: (next: Preset, warnings?: readonly unknown[]): boolean => {
        const refusal = nexusVersionReloadRefusal(next, nexusVersion, presetFile);
        if (refusal !== null) {
          if (!outdated) line(io.stderr, refusal);
          outdated = true;
          // As a first signal does: runs in flight end and are judged, then the daemon drains.
          engine!.stopDispatching();
          stop.abort();
          return false;
        }
        engine!.usePreset(next);
        notifier!.usePreset(next);
        feed!.usePreset(next, warnings);
        return true;
      },
    };
    let notifier: ReturnType<typeof createNotifier> | null = null;
    let feed: ReturnType<typeof createSubscriptionFeed> | null = null;
    const gate = createReadinessGate({
      board,
      preset,
      projectDir,
      file: presetFile,
      reloader,
      reloads,
      engine: { holdDispatching: (held) => engine!.holdDispatching(held) },
      io,
      host: hostName,
      daemonId,
      rerun,
    });
    engine = await createTickEngine({
      board,
      preset,
      projectDir,
      daemonId,
      machine,
      stops: io.interventions,
      host,
      cgroups,
      readiness: gate.view(),
      ...(io.presetLibrary === undefined ? {} : { presetLibrary: io.presetLibrary }),
    });
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    const printer = reportPrinter(io);
    // A signal that lands inside a pass's launch lets that launch finish, after the
    // notice said nothing was in flight: the pass's report, which comes before the
    // drain, is the first chance to name the run the drain will wait for.
    let lateChecked = false;
    const onReport = (report: TickReport) => {
      printer.report(report);
      if (signals === 0 || lateChecked) return;
      lateChecked = true;
      const runs = engine!.inFlight();
      if (noticedNone && runs.length > 0) line(io.stderr, formatStopNotice(runs));
    };
    notifier = createNotifier({ board, projectDir, preset, ...(io.clock === undefined ? {} : { now: io.clock }) });
    const notify = () => notifier.pass();
    // Sends run on the deliverer's own promises: a pass only queues and kicks it.
    deliverer = createDeliverer({ board, ...io.subscriptionDelivery });
    feed = createSubscriptionFeed({ board, projectDir, preset, daemonId, kick: () => deliverer!.kick() });
    const subscriptions = (report: TickReport) => feed.pass(report);
    const commit = async () => {
      await board.commitPending();
      return [];
    };
    // The verdicts checked before the board opened, recorded and said before the first pass.
    await gate.start(readiness);
    if (command === "tick") {
      await runOnce(engine, { onReport, notify, subscriptions, commit });
    } else if (command === "run") {
      await runUntilQuiet(engine, { onReport, intervalSecs, signal: stop.signal, notify, subscriptions, commit });
    } else {
      const gc = createGarbageCollector({ board, stampFile: board.paths.gcStampFile });
      // The project's triggers run beside the tick loop, on their own timers, while the daemon does.
      // Loaded here: its renderers reach src/tui/, which no static import of this module may.
      const { startDaemonTriggers } = await import("../triggers/daemon.js");
      triggers = startDaemonTriggers({
        projectDir,
        daemonId,
        pid: io.pid ?? process.pid,
        out: (text) => line(io.stdout, text),
        err: (text) => line(io.stderr, text),
      });
      await runDaemon(engine, {
        onReport,
        intervalSecs,
        signal: stop.signal,
        notify,
        subscriptions,
        commit,
        onError: (err) => line(io.stderr, `nexus transit daemon: the pass failed, retrying: ${errorMessage(err)}`),
        beforeTick: () => gate.beforeTick(),
        whenIdle: async () => {
          const outcome = await gc.maybeCollect();
          if (outcome.kind === "collected") line(io.stdout, formatGcLine(outcome.result));
          else if (outcome.kind === "failed") line(io.stderr, `gc: failed: ${errorMessage(outcome.error)}`);
        },
      });
      // After the drain: every trigger lease it holds is let go for a window to take.
      triggers?.stop();
    }
    printer.close(command !== "tick" && stop.signal.aborted);
    return outdated ? 1 : 0;
  } catch (err) {
    line(io.stderr, `nexus transit ${command}: ${errorMessage(err)}`);
    return 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    triggers?.stop();
    // Due deliveries get a short grace to be sent; the rest stay queued for the next driver.
    await deliverer?.stop();
    lock?.release();
    await machine?.close();
    await board.close();
  }
}

/**
 * `nexus transit status`: reads the board and never creates one. Loads the preset
 * (`--preset`, else the project's) at most once, only when a card could be waiting
 * on a person or capacity, or is resolved and still stalled, and never with `mur
 * doctor`; runs no mur and writes nothing. `--json` prints `statusJson`'s document.
 */
async function runStatus(args: string[], io: TransitCliIo): Promise<number> {
  let values: { project?: string; preset?: string; json?: boolean; help?: boolean };
  try {
    values = parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: { project: { type: "string" }, preset: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    }).values;
  } catch (err) {
    return writeUsageError(io, `nexus transit status: ${errorMessage(err)}`);
  }
  if (values.help) {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const presetFile = presetFileFor(io, projectDir, values.preset);
  const board = await openExistingBoard(io, projectDir, "status");
  if (board === null) return 1;
  try {
    const now = (io.now ?? io.clock ?? Date.now)();
    const view = await loadStatus(board, io, { projectDir, presetFile, now, tracks: values.json === true });
    if (values.json === true) writeJson(io.stdout, statusJson(view, now));
    else io.stdout.write(formatStatus(view));
    return 0;
  } catch (err) {
    refuse(io, "failed", `nexus transit: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}

/**
 * `nexus transit attach|resume <card>`: one card, by a crd_ id, a number or a legacy id,
 * on a board that must already exist. `resume` loads the preset as `tick` does; `attach`
 * needs none.
 */
async function runCardCommand(command: CardCommand, args: string[], io: TransitCliIo): Promise<number> {
  let values: { project?: string; preset?: string; member?: string; track?: string; help?: boolean };
  let ref: CardRef;
  let refText: string;
  try {
    const parsed = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        project: { type: "string" },
        help: { type: "boolean", short: "h" },
        ...(command === "attach" ? { member: { type: "string" }, track: { type: "string" } } : {}),
        ...(command === "resume" ? { preset: { type: "string" }, track: { type: "string" } } : {}),
      },
    });
    values = parsed.values as typeof values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    if (parsed.positionals.length !== 1) {
      throw new UsageError(
        parsed.positionals.length === 0
          ? `nexus transit ${command}: name one card: a crd_ id, a number or a legacy id`
          : `nexus transit ${command}: takes one card, got ${parsed.positionals.length}`,
      );
    }
    refText = parsed.positionals[0];
    ref = parseCardRef(command, refText);
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `nexus transit ${command}: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  let preset: Preset | null = null;
  if (command === "resume") {
    preset = await loadCommandPreset(command, io, projectDir, values.preset);
    if (preset === null) return 1;
  }
  const board = await openExistingBoard(io, projectDir, command);
  if (board === null) return 1;
  try {
    const card = await board.findCard(ref);
    if (card === null) {
      line(io.stderr, `nexus transit ${command}: no card ${refText} on the board`);
      return 1;
    }
    const commands = await import("./session/commands.js");
    const base = { board, card, ref: refText, projectDir };
    const track = values.track === undefined ? {} : { track: values.track };
    if (command === "attach") {
      return await commands.runAttach(io, { ...base, ...track, ...(values.member === undefined ? {} : { member: values.member }) });
    }
    return await commands.runResume(io, { ...base, ...track, preset: preset! });
  } catch (err) {
    line(io.stderr, `nexus transit ${command}: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}

/** The commands `--json` puts in JSON mode: their refusals print an error document on stdout. */
const JSON_COMMANDS = new Set<string>([
  "status",
  "needs",
  "capacity",
  "ls",
  "show",
  "deliverables",
  "history",
  "logs",
  "cost",
  "subscribers",
  "why",
]);

/**
 * One of JSON_COMMANDS under `--json`. stdout passes straight through (so `logs
 * -f` streams); stderr is held. On a nonzero exit the held text is dropped and
 * stdout gets one `{"error":{"code","message"}}` document: the first refusal's
 * code and message, else `failed` and the held text. On success anything held
 * goes to stderr unchanged. The exit code is the command's own.
 */
async function runAsJson(command: string, args: string[], io: TransitCliIo): Promise<number> {
  let held = "";
  const stderr = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      held += chunk.toString();
      done();
    },
  });
  const refusal: RefusalSlot = { code: null, message: null };
  const inner: TransitCliIo = { ...io, stderr, refusal };
  let code: number;
  try {
    if (command === "status") code = await runStatus(args, inner);
    else if (command === "needs") code = await (await import("./needsCommand.js")).runNeedsCommand(args, inner);
    else if (command === "capacity") code = await (await import("./capacityCommand.js")).runCapacityCommand(args, inner);
    else if (command === "cost") code = await (await import("./trace/command.js")).runTraceCommand(command, args, inner);
    else if (command === "subscribers") code = await (await import("./subscriptions/command.js")).runSubscribersCommand(args, inner);
    else if (command === "why") code = await (await import("./readiness/whyCommand.js")).runWhyCommand(args, inner);
    else {
      const { runInterventionCommand } = await import("./intervene/commands.js");
      code = await runInterventionCommand(command as InterventionCommand, args, inner);
    }
  } catch (err) {
    refuse(inner, "failed", `nexus transit ${command}: ${errorMessage(err)}`);
    code = 1;
  }
  if (code === 0) {
    if (held !== "") io.stderr.write(held);
    return 0;
  }
  writeJson(io.stdout, errorDocument(refusal.code ?? "failed", refusal.message ?? held.trimEnd()));
  return code;
}

/** Runs `nexus transit <argv>`. Resolves with the exit code: 0 done, 1 failed or refused, 2 usage. */
export async function runTransitCli(argv: readonly string[], io: TransitCliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h") {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }
  if (!(COMMANDS as readonly string[]).includes(command)) {
    line(io.stderr, `nexus transit: unknown command "${command}"; commands: ${COMMANDS.join(", ")}`);
    return 2;
  }
  if (io.actor !== undefined && (io.actor.trim() === "" || /[\r\n]/.test(io.actor))) {
    return writeUsageError(io, `nexus transit: the caller's actor must be one line of non-blank text, got ${JSON.stringify(io.actor)}`);
  }
  if ((DRIVER_COMMANDS as readonly string[]).includes(command)) return runDriver(command as DriverCommand, rest, io);
  if (JSON_COMMANDS.has(command) && jsonRequested(rest)) return runAsJson(command, rest, io);
  if (command === "status") return runStatus(rest, io);
  if (command === "needs") return (await import("./needsCommand.js")).runNeedsCommand(rest, io);
  if (command === "capacity") return (await import("./capacityCommand.js")).runCapacityCommand(rest, io);
  if ((CARD_COMMANDS as readonly string[]).includes(command)) return runCardCommand(command as CardCommand, rest, io);
  if ((INTERVENTION_COMMANDS as readonly string[]).includes(command)) {
    const { runInterventionCommand } = await import("./intervene/commands.js");
    return runInterventionCommand(command as InterventionCommand, rest, io);
  }
  if (command === "cost") return (await import("./trace/command.js")).runTraceCommand(command, rest, io);
  if (command === "event") return (await import("./domainEvent.js")).runEventCommand(rest, io);
  if (command === "log") return (await import("./logCommand.js")).runLogCommand(rest, io);
  if (command === "subscribe") return (await import("./subscriptions/command.js")).runSubscribeCommand(rest, io);
  if (command === "unsubscribe") return (await import("./subscriptions/command.js")).runUnsubscribeCommand(rest, io);
  if (command === "subscribers") return (await import("./subscriptions/command.js")).runSubscribersCommand(rest, io);
  if (command === "add") return (await import("./authorCommand.js")).runAddCommand(rest, io);
  if (command === "edit") return (await import("./authorCommand.js")).runEditCommand(rest, io);
  if (command === "dep") return (await import("./authorCommand.js")).runDepCommand(rest, io);
  if (command === "touches") return (await import("./touchesCommand.js")).runTouchesCommand(rest, io);
  if (command === "serve") return (await import("./boardTool/serve.js")).runServeCommand(rest, io);
  if (command === "operator") return (await import("./operator/command.js")).runOperatorCommand(rest, io);
  if (command === "doctor") return (await import("./readiness/doctorCommand.js")).runDoctorCommand(rest, io);
  if (command === "why") return (await import("./readiness/whyCommand.js")).runWhyCommand(rest, io);
  if (command === "preset") return (await import("./presetPackage/command.js")).runPresetCommand(rest, io);
  if (command === "prove") return (await import("./prove/command.js")).runProveCommand(rest, io);
  if (command === "target") return (await import("./target/command.js")).runTargetCommand(rest, io);
  if (command === "board") return (await import("./backup/command.js")).runBoardCommand(rest, io);

  let values: { project?: string; preset?: string; watch?: boolean; reason?: string; help?: boolean };
  let positionals: string[];
  let reason: string | undefined;
  try {
    const parsed = parseArgs({
      args: [...rest],
      strict: true,
      allowPositionals: true,
      options:
        command === "import"
          ? {
              project: { type: "string" },
              preset: { type: "string" },
              watch: { type: "boolean" },
              reason: { type: "string" },
              help: { type: "boolean", short: "h" },
            }
          : { project: { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    values = parsed.values;
    positionals = parsed.positionals;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    reason = checkReason(command, values.reason);
    if (command === "import" && values.watch && positionals.length > 0) {
      throw new UsageError("nexus transit import: --watch watches the project's card folder and takes no paths");
    }
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `nexus transit ${command}: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const refusal = workspaceProjectRefusal(projectDir);
  if (refusal !== null) {
    line(io.stderr, `nexus transit: ${refusal}`);
    return 1;
  }
  if (command === "import") {
    const movedOut = readMovedOut(boardPaths(projectDir));
    if (movedOut !== null) {
      line(io.stderr, `nexus transit import: ${movedOutMessage(movedOut)}`);
      return 1;
    }
  }
  let check: ImportFieldCheck | null = null;
  if (command === "import") {
    check = await loadImportFieldCheck(io, projectDir, values.preset, "import");
    if (check === null) return 1;
  }
  let board: BoardService;
  try {
    board = await openBoard({
      projectDir,
      ...io.boardOptions,
      ...(io.clock === undefined ? {} : { clock: io.clock }),
      history: commandHistory(command, { actor: io.actor, reason: reason ?? null }),
    });
  } catch (err) {
    if (err instanceof BoardError) {
      line(io.stderr, `nexus transit: ${err.message}`);
      return 1;
    }
    throw err;
  }
  try {
    if (command === "import") {
      return values.watch
        ? await runWatch(io, board, projectDir, check!)
        : await runImport(io, board, projectDir, positionals, check!);
    }
    throw new UsageError(`nexus transit: unknown command "${command}"`);
  } catch (err) {
    line(io.stderr, `nexus transit: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}
