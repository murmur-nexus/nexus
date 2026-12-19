import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import { parse as parseYaml } from "yaml";

import { driverActor } from "../actor.js";
import { openBoard, type BoardEvent, type BoardService, type CardStatus, type Deliverable, type Report } from "../board/index.js";
import { formatCardFileProblem, importCardFiles } from "../cards/index.js";
import type { TransitCliIo } from "../command.js";
import type { MachineCapsules } from "../../capsuleRegistry.js";
import type { Preset, RosterRef } from "../preset/index.js";
import { createTickEngine, daemonIdFor, runUntilQuiet, type LaunchedRun, type RunLauncher, type RunReportReader, type TickEngine, type TickReport } from "../run/index.js";
import { resolveDeliverableUri } from "../run/postConditions.js";
import type { Canary, ProvingSet } from "./canary.js";
import { addressNow, computeCoverage, runnableAddresses, type CardRecord, type WaitObservation } from "./coverage.js";
import {
  evidenceFileName,
  formatEvidence,
  personDetail,
  type CleanupResult,
  type EvidenceInput,
  type Handover,
  type ProvingReport,
  type ReportPackage,
} from "./report.js";
import { canaryProblems, judgeResults, type CanaryOutcome, type EvidenceDeliverable, type JudgeRunInput } from "./results.js";
import { makeScratchProject, planCopies, scratchWorkspaceFactory, writeCardFiles, type ScratchProject } from "./scratch.js";
import { createStandIns, type ProveCard, type StandIns } from "./standins.js";
import { makeSteerCommitter } from "./steerCommit.js";
import { errorMessage, sha256Hex } from "../../util.js";

// One proving run: a throwaway project in the run's private temporary folder (made, with
// the preset's copy in it, by prepareProveRun in source.ts), the canaries
// imported with fresh ids, and the real tick engine driving them with stand-ins at its
// seams. A person's steps go through the real `mv` and `event` commands, only while the
// board is quiet. Coverage, canary results and judge measurements come from the board's
// own records, read before everything the run created is removed.

interface ProveRunInput {
  /** Loaded from the run's copy, every workspace budget removed. */
  preset: Preset;
  /** The source preset file, absolute: what the report names. */
  presetFile: string;
  /** Of the source preset file. */
  presetDigest: string;
  /** The run's private temporary folder, already holding the copy at `<root>/preset`. */
  root: string;
  /** The preset file in the copy: what the engine, the person steps and the stand-ins read. */
  runPresetFile: string;
  /** The package and its values, for a package run; null for a plain preset. */
  package: ReportPackage | null;
  set: ProvingSet;
  live: boolean;
  repeat: number;
  deadlineSecs: number;
  keep: boolean;
  io: TransitCliIo;
  nexusVersion: string;
  liveLauncher: () => RunLauncher;
  liveReports: () => RunReportReader;
  /** Runs `nexus transit <argv>` in-process: the person steps. */
  runCli: (argv: readonly string[], io: TransitCliIo) => Promise<number>;
  /** A line for the person watching (stderr in text mode). */
  note?: (text: string) => void;
}

type ProveRunResult =
  /** Refused after the temporary folder was made (the importer's refusal): every line, and what was cleaned up. */
  | { kind: "refused"; lines: string[]; root: string; cleanup: CleanupResult }
  | { kind: "done"; report: ProvingReport; evidence: { name: string; text: string }[]; interrupted: boolean };

const SETTLED_FOR_PERSON: ReadonlySet<CardStatus> = new Set(["idle", "stalled", "complete", "awaiting"]);

/** The `never` handovers: what a proving run does not run, and what holds no canary back. */
const NEVER_RUN = "notify, confirm_check, preflight probes, operators and subscribers do not run";
const NEVER_HELD = "workspace budgets and this machine's capacity (--max-capsules, memory, CPU) hold no canary back";

const NO_CAPSULES: MachineCapsules = { capsules: new Map(), formations: [], standalone: [] };

function message(err: unknown): string {
  return errorMessage(err);
}

function sink(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  return {
    stream: new Writable({
      write(chunk, _enc, cb) {
        chunks.push(String(chunk));
        cb();
      },
    }),
    text: () => chunks.join(""),
  };
}

/** A deliverable's file as it is in `workspace` now, and whether it changed since the board recorded it. */
function readDeliverable(d: Pick<Deliverable, "kind" | "uri" | "content">, workspace: string | null): EvidenceDeliverable {
  const at = resolveDeliverableUri(d.uri, workspace);
  if ("problem" in at) return { kind: d.kind, uri: d.uri, content: null, changed: false };
  try {
    const bytes = fs.readFileSync(at.path);
    const changed = d.content.sha256 !== null && sha256Hex(bytes) !== d.content.sha256;
    return { kind: d.kind, uri: d.uri, content: bytes.toString("utf8"), changed };
  } catch {
    return { kind: d.kind, uri: d.uri, content: null, changed: false };
  }
}

/** The manifest, installed capsule or roster a roster reference names, as the report shows it. */
function rosterText(roster: RosterRef, baseDir: string): string {
  if (roster.kind === "manifest") return path.relative(baseDir, roster.manifest);
  if (roster.kind === "installed") return `${roster.capsule}@${roster.version}`;
  return path.relative(baseDir, roster.dir) || ".";
}

/**
 * `; inference <transport>, model <model>` from the manifest, or "" when it cannot be read.
 * `presetModel` is the executor's `model`, which the run launches with in place of the manifest's.
 */
function inferenceText(roster: RosterRef, presetModel: string | null): string {
  if (roster.kind !== "manifest") return "";
  try {
    const m = parseYaml(fs.readFileSync(roster.manifest, "utf8")) as { inference?: { transport?: unknown; model?: unknown } } | null;
    const parts: string[] = [];
    if (typeof m?.inference?.transport === "string") parts.push(`inference ${m.inference.transport}`);
    if (presetModel !== null) parts.push(`model ${presetModel} (preset)`);
    else if (typeof m?.inference?.model === "string") parts.push(`model ${m.inference.model}`);
    return parts.length === 0 ? "" : `; ${parts.join(", ")}`;
  } catch {
    return "";
  }
}

/** Runs the proving set on a scratch board and reports what it exercised. Never throws: a failure is a problem in the report. */
export async function runProving(input: ProveRunInput): Promise<ProveRunResult> {
  const { preset, set, io, root } = input;
  const startedAt = Date.now();
  // Where the engine writes a team run's briefing file (briefingFilePath), read now: os.tmpdir() follows $TMPDIR.
  const BRIEFING_DIR = path.join(os.tmpdir(), "nexus-transit-briefings");
  const briefingDirExisted = fs.existsSync(BRIEFING_DIR);
  const plan = planCopies(set.canaries, { live: input.live, repeat: input.repeat });

  let scratch: ScratchProject | null = null;
  let board: BoardService | null = null;
  let engine: TickEngine | null = null;
  let standIns: StandIns | null = null;
  const cards: ProveCard[] = [];
  const failures: string[] = [];
  let refusal: string[] | null = null;

  // Everything read before cleanup.
  const records: CardRecord[] = [];
  const outcomes: CanaryOutcome[] = [];
  const judgeInputs: JudgeRunInput[] = [];
  const evidence: EvidenceInput[] = [];
  const handovers: Handover[] = [];
  const left: string[] = [];

  const stop = new AbortController();
  let deadlineHit = false;
  let interrupted = false;
  let signals = 0;
  const atAbort = new Map<string, string>();
  const waits = new Map<string, WaitObservation[]>();
  let capacityHeld = false;
  const persons = new Map<string, { applied: number; refused: { index: number; line: string } | null }>();
  const personHandovers = new Map<string, number[]>();

  const stopLive = async () => {
    await Promise.all((standIns?.liveRuns() ?? []).map((run) => run.stop().catch(() => undefined)));
  };
  const abort = () => {
    if (stop.signal.aborted) return;
    for (const run of engine?.inFlight() ?? []) atAbort.set(run.cardId, `${run.address} running`);
    engine?.stopDispatching();
    stop.abort();
  };
  const timer = setTimeout(() => {
    deadlineHit = true;
    abort();
    void stopLive();
  }, input.deadlineSecs * 1000);
  const onSignal = () => {
    signals++;
    interrupted = true;
    abort();
    if (signals > 1) void stopLive();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    scratch = makeScratchProject(root, set);
    const factory = scratchWorkspaceFactory(scratch);
    // Every run works from the copy: a live judge's `mur run --manifest` writes a murmur.lock
    // beside a manifest that has none, and the copy's preset has no workspace budget.
    const runPreset = preset;
    const projectDir = scratch.projectDir;
    const daemonId = daemonIdFor(projectDir);
    board = await openBoard({
      projectDir,
      ...io.boardOptions,
      ...(io.clock === undefined ? {} : { clock: io.clock }),
      history: { mode: "deferred", action: "tick", actor: driverActor("prove", daemonId, io.pid ?? process.pid), reason: null },
    });

    // The canaries as plain card files, imported against the preset's card fields.
    const inputs = writeCardFiles(projectDir, plan.copies);
    const imported = await importCardFiles(
      board,
      inputs.map((i) => ({ path: i.path, bytes: i.bytes })),
      { cardFields: preset.cardFields.map((f) => ({ name: f.name, type: f.type, options: f.options })), eventPath: (p) => path.relative(projectDir, p) },
    );
    const refused: string[] = [];
    imported.outcomes.forEach((outcome, i) => {
      const copy = inputs[i].copy;
      if (outcome.kind === "refused") {
        refused.push(formatCardFileProblem({ ...outcome.problem, path: path.relative(io.cwd, copy.canary.file) || copy.canary.file }));
      } else {
        cards.push({ cardId: outcome.cardId, number: outcome.number, name: copy.name, canary: copy.canary, copy: copy.copy });
      }
    });
    await board.commitPending();
    if (refused.length > 0) {
      refusal = refused;
      throw new RefusedImport();
    }
    for (const card of cards) persons.set(card.cardId, { applied: 0, refused: null });

    const boardId = (await board.info()).boardId;
    standIns = createStandIns({
      preset: runPreset,
      boardId,
      projectDir,
      reportsDir: path.join(root, "canary-reports"),
      fixturesDir: set.fixturesDir,
      cards,
      live: input.live,
      liveLauncher: input.liveLauncher,
      liveReports: input.liveReports,
      commitSteer: makeSteerCommitter({ preset: runPreset, projectDir, factory, board, actor: daemonId }),
      onJudge: (card, address) => input.note?.(`prove: card ${card.number} ${card.name}: the judge ${address} runs its real capsule`),
      ...(io.clock === undefined ? {} : { clock: io.clock }),
    });
    engine = await createTickEngine({
      board,
      preset: runPreset,
      projectDir,
      daemonId,
      launcher: standIns.launcher,
      reports: standIns.reports,
      scripts: standIns.scripts,
      checks: standIns.checks,
      preflight: standIns.preflight,
      workspace: factory,
      // A proving run never consults this machine's capacity: no machine file, no host memory or CPU.
      machine: null,
      host: null,
      cgroups: null,
      ...(io.clock === undefined ? {} : { clock: io.clock }),
    });

    const known = new Set(cards.map((c) => c.cardId));
    const observe = (report: TickReport) => {
      capacityHeld = false;
      for (const e of report.entries) {
        if (e.kind !== "waiting" || !known.has(e.cardId)) continue;
        if (e.rule === "capacity") capacityHeld = true;
        const list = waits.get(e.cardId) ?? [];
        list.push({ rule: e.rule, point: e.point, address: e.address, to: e.to });
        waits.set(e.cardId, list);
      }
    };

    // A person's steps, through the real commands, each card's in file order, only while the board is quiet.
    const personIo = (): { io: TransitCliIo; err: () => string } => {
      const out = sink();
      const err = sink();
      return {
        io: {
          cwd: root,
          stdout: out.stream,
          stderr: err.stream,
          interactive: false,
          interventions: { workspace: factory, readMachine: async () => NO_CAPSULES },
          machineFile: path.join(root, "machine.sqlite"),
          nexusVersion: input.nexusVersion,
          ...(io.clock === undefined ? {} : { clock: io.clock }),
          ...(io.pid === undefined ? {} : { pid: io.pid }),
          ...(io.boardOptions === undefined ? {} : { boardOptions: io.boardOptions }),
        },
        err: err.text,
      };
    };
    const applyPersonSteps = async (): Promise<boolean> => {
      let applied = false;
      for (const card of cards) {
        if (stop.signal.aborted) break;
        const state = persons.get(card.cardId)!;
        if (state.refused !== null || state.applied >= card.canary.persons.length) continue;
        if (standIns!.runs.get(card.cardId)!.judge !== null) continue;
        const step = card.canary.persons[state.applied];
        const now = await board!.getCard(card.cardId);
        if (now.stage !== step.at || now.running || !SETTLED_FOR_PERSON.has(now.status)) continue;
        const common = ["--project", projectDir, "--preset", input.runPresetFile, "--reason", `nexus transit prove: canary ${card.name}`];
        const verb = step.move !== null ? "mv" : "event";
        const argv = step.move !== null ? ["mv", String(card.number), step.move, "--yes", ...common] : ["event", step.event!, "--card", String(card.number), ...common];
        const run = personIo();
        const code = await input.runCli(argv, run.io);
        if (code === 0) {
          state.applied++;
          applied = true;
          const key = `${step.at}\n${verb}\n${step.move ?? step.event}`;
          personHandovers.set(key, [...(personHandovers.get(key) ?? []), card.number]);
        } else {
          const first = run.err().split("\n").find((l) => l.trim() !== "") ?? `exit ${code}`;
          state.refused = { index: state.applied, line: `nexus transit ${verb} refused: ${first}` };
        }
      }
      return applied;
    };

    const commit = async () => {
      await board!.commitPending();
      return [];
    };
    let applied: boolean;
    do {
      await runUntilQuiet(engine, { onReport: observe, intervalSecs: 1, signal: stop.signal, commit });
      if (stop.signal.aborted) break;
      applied = await applyPersonSteps();
      if (!applied && capacityHeld && !stop.signal.aborted) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1000);
          stop.signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
        });
        applied = true;
      }
    } while (applied && !stop.signal.aborted);
    // Runs still in flight after an abort are reaped here; a deadline has stopped the live ones.
    if (engine.inFlight().length > 0) await engine.drain();
    await board.commitPending();

    // ── Read everything back, before cleanup ──
    for (const card of cards) {
      const state = standIns.runs.get(card.cardId)!;
      const now = await board.getCard(card.cardId);
      const transitions = await board.listTransitions(card.cardId);
      const reports = await board.listReports(card.cardId);
      const events = await board.listEvents({ cardId: card.cardId });
      const deliverables = await board.listDeliverables(card.cardId, { includeSuperseded: true });
      const record: CardRecord = {
        canary: card.canary.name,
        kind: card.canary.kind,
        copy: card.copy,
        cardId: card.cardId,
        number: card.number,
        createdStage: card.canary.card.stage,
        transitions,
        reports,
        events,
        waits: waits.get(card.cardId) ?? [],
        workspace: state.workdir,
      };
      records.push(record);
      const where = addressNow(now.stage, transitions);
      const ended = { stage: now.stage, track: where.track, status: now.status };
      const person = persons.get(card.cardId)!;
      let deadline: string | null = null;
      if (deadlineHit) {
        const pending = person.refused === null && person.applied < card.canary.persons.length && state.judge === null;
        const wasRunning = atAbort.get(card.cardId);
        if (wasRunning !== undefined || pending) {
          deadline = `the deadline (${input.deadlineSecs}s) passed while it was ${wasRunning ?? `${now.stage} ${now.status}`}`;
        }
      }
      const problems = canaryProblems({
        canary: card.canary,
        runs: state.runs,
        noSteer: state.noSteer,
        measured: state.judge !== null,
        personsApplied: person.applied,
        personRefused: person.refused,
        ended,
        deadline,
      });
      outcomes.push({
        name: card.name,
        file: card.canary.file,
        kind: card.canary.kind,
        copy: card.copy,
        card: card.number,
        about: card.canary.about,
        ended,
        expect: card.canary.expect,
        met: problems.length === 0,
        problems,
        skipped: null,
        leftOut: [...state.leftOut]
          .map(([p, reason]) => ({ path: p, reason }))
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      });

      const workspace = state.workdir;
      const evDeliverables = deliverables.map((d) => readDeliverable(d, workspace));
      evidence.push({
        number: card.number,
        canary: card.name,
        title: now.title,
        about: card.canary.about,
        defect: card.canary.defect,
        stallReason: now.status === "stalled" ? stallReasonOf(events) : null,
        transitions,
        reports,
        deliverables: evDeliverables,
      });

      if (card.canary.judge !== null) {
        const judge = card.canary.judge;
        const judgeReport = firstReportAt(reports, judge);
        const spawned = events.find((e) => e.kind === "capsule-spawned" && (e.payload as { track?: unknown } | null)?.track === judge);
        const session = sessionOf(spawned, state.judge?.run ?? null);
        if (session.recordsDir !== null) left.push(session.recordsDir);
        const judgeWorkdir = state.judge?.workdir ?? workspace;
        judgeInputs.push({
          canary: card.canary,
          name: card.name,
          copy: card.copy,
          card: card.number,
          report: judgeReport,
          deadline: deadlineHit && atAbort.has(card.cardId),
          session: session.sessionId,
          recordsDir: session.recordsDir,
          deliverables:
            judgeReport === null ? [] : deliverables.filter((d) => d.reportId === judgeReport.reportId).map((d) => readDeliverable(d, judgeWorkdir)),
        });
      }
    }

    // ── Handovers ──
    for (const [key, applied] of personHandovers) {
      const [at, verb, target] = key.split("\n");
      const numbers = [...applied].sort((a, b) => a - b);
      handovers.push({ kind: "person", at, detail: personDetail(verb === "mv" ? "move" : "event", target, numbers), cards: numbers });
    }
    for (const at of runnableAddresses(preset)) {
      if (!at.script) continue;
      const numbers = cards.filter((c) => standIns!.runs.get(c.cardId)!.realScripts.has(at.address)).map((c) => c.number);
      if (numbers.length > 0) handovers.push({ kind: "script", at: at.address, detail: "runs its apply script on this host", cards: numbers });
    }
  } catch (err) {
    if (!(err instanceof RefusedImport)) failures.push(`nexus transit prove: ${message(err)}`);
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  // Read from the copy's manifests, so before the temporary folder goes.
  const live = liveHandovers(preset, set.canaries, input.live, input.repeat);

  // ── Cleanup: drain, close, briefings, the temporary folder ──
  const cleanup: CleanupResult = { removed: [], kept: null, left: [...new Set(left)], errors: [] };
  try {
    if (engine !== null) {
      engine.stopDispatching();
      if (failures.length > 0) await stopLive();
      if (engine.inFlight().length > 0) await engine.drain();
    }
  } catch (err) {
    failures.push(`nexus transit prove: the last runs could not be reaped: ${message(err)}`);
  }
  try {
    await board?.close();
  } catch (err) {
    cleanup.errors.push(`${scratch?.projectDir ?? root}: the board did not close: ${message(err)}`);
  }
  if (fs.existsSync(BRIEFING_DIR)) {
    for (const name of fs.readdirSync(BRIEFING_DIR)) {
      if (!cards.some((c) => name.startsWith(`${c.cardId}-`))) continue;
      const file = path.join(BRIEFING_DIR, name);
      try {
        fs.rmSync(file, { force: true });
        cleanup.removed.push(file);
      } catch (err) {
        cleanup.errors.push(`${file}: ${message(err)}`);
      }
    }
    if (!briefingDirExisted) {
      try {
        fs.rmdirSync(BRIEFING_DIR);
      } catch {
        // Another run's briefings are still there.
      }
    }
  }
  if (input.keep) cleanup.kept = root;
  else {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      cleanup.removed.unshift(root);
    } catch (err) {
      cleanup.errors.push(`${root}: ${message(err)}`);
    }
  }

  if (refusal !== null) return { kind: "refused", lines: refusal, root, cleanup };

  // ── The report ──
  for (const canary of plan.skipped) {
    outcomes.push({
      name: canary.name,
      file: canary.file,
      kind: canary.kind,
      copy: 1,
      card: null,
      about: canary.about,
      ended: null,
      expect: canary.expect,
      met: null,
      problems: [],
      skipped: "needs --live",
      leftOut: [],
    });
  }
  outcomes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  handovers.push(...live);
  handovers.push({ kind: "never", at: null, detail: NEVER_RUN, cards: [] });
  handovers.push({ kind: "never", at: null, detail: NEVER_HELD, cards: [] });

  const coverage = computeCoverage(preset, records);
  const judges = judgeResults(set.canaries, judgeInputs, input.live);
  const unmet = outcomes.some((o) => o.skipped === null && !o.met);
  const exitCode = interrupted ? 130 : unmet || failures.length > 0 || deadlineHit || cleanup.errors.length > 0 ? 1 : 0;
  const report: ProvingReport = {
    preset: { name: preset.name, file: input.presetFile, digest: input.presetDigest },
    package: input.package,
    proving: set.dir,
    nexus: input.nexusVersion,
    startedAt,
    endedAt: Date.now(),
    live: input.live,
    repeat: input.repeat,
    deadlineSecs: input.deadlineSecs,
    counts: {
      steered: set.canaries.filter((c) => c.kind === "steered").length,
      planted: set.canaries.filter((c) => c.kind === "planted").length,
      control: set.canaries.filter((c) => c.kind === "control").length,
    },
    handovers,
    canaries: outcomes,
    coverage,
    judges,
    problems: failures,
    root,
    cleanup,
    exitCode,
  };
  return {
    kind: "done",
    report,
    evidence: evidence.map((e) => ({ name: evidenceFileName(e), text: formatEvidence(e) })),
    interrupted,
  };
}

class RefusedImport extends Error {}

/** The latest `card-stalled` event's reason. */
function stallReasonOf(events: readonly BoardEvent[]): string | null {
  const stalled = events.filter((e) => e.kind === "card-stalled").at(-1);
  if (stalled === undefined) return null;
  const reason = (stalled.payload as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" ? reason : stalled.reason;
}

/** The first report at `address` (a stage, or `Stage.track`), oldest first. */
function firstReportAt(reports: readonly Report[], address: string): Report | null {
  const dot = address.lastIndexOf(".");
  const stage = dot === -1 ? address : address.slice(0, dot);
  const track = dot === -1 ? null : address.slice(dot + 1);
  const at = reports.filter((r) => r.stage === stage && (r.track ?? null) === track).sort((a, b) => a.at - b.at);
  return at[0] ?? null;
}

/** The judge's session and records dir: from its `capsule-spawned` event, else from the launch. */
function sessionOf(spawned: BoardEvent | undefined, run: LaunchedRun | null): { sessionId: string | null; recordsDir: string | null } {
  const payload = (spawned?.payload ?? null) as { sessionId?: unknown; sessions?: { entry?: unknown; recordsDir?: unknown }[] } | null;
  const entry = payload?.sessions?.find((s) => s.entry === true) ?? payload?.sessions?.[0];
  const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : (run?.reportSessionId ?? null);
  const recordsDir = typeof entry?.recordsDir === "string" ? entry.recordsDir : (run?.sessions.find((s) => s.entry)?.recordsDir ?? null);
  return { sessionId, recordsDir };
}

/** One `live` line per judge address: which capsule its planted and control canaries run, and on what inference. */
function liveHandovers(preset: Preset, canaries: readonly Canary[], live: boolean, repeat: number): Handover[] {
  const out: Handover[] = [];
  for (const at of runnableAddresses(preset)) {
    const measured = canaries.filter((c) => c.judge === at.address);
    if (measured.length === 0) continue;
    const executor = at.track?.executor ?? (at.stage.work.kind === "single" ? at.stage.work.executor : null);
    if (executor === null || executor.type !== "roster") continue;
    const n = measured.length * (live ? repeat : 1);
    const what = rosterText(executor.roster, preset.baseDir);
    out.push({
      kind: "live",
      at: at.address,
      detail: `${live ? "runs" : "not run (pass --live to run)"} ${what} for ${n} canaries${inferenceText(executor.roster, executor.model)}`,
      cards: [],
    });
  }
  return out;
}

