import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { CapsuleReport } from "murmur-sdk-ts";

import { addressOf, type Preset, type RosterRef } from "../preset/index.js";
import type { ConfirmCheckRunner } from "../run/confirmCheck.js";
import type { FormationLaunchRequest, LaunchedRun, RunEnd, RunLauncher, RunSession, SingleLaunchRequest } from "../run/launcher.js";
import type { PreflightProbeFn } from "../run/preflight.js";
import type { ReportLocation, ReportRead, RunReportReader } from "../run/reports.js";
import { hostScriptLauncher, type LaunchedScript, type ScriptEnd, type ScriptLauncher } from "../run/script.js";
import type { RunnableRoster } from "../run/select.js";
import { type Canary, type Steer, patchPaths } from "./canary.js";
import { runnableAddresses } from "./coverage.js";
import { ignoredInWorkspace } from "./ignored.js";
import { proveGitEnv } from "./scratch.js";
import { SteerCommitRefused, type LeftOut, type SteerCommitter } from "./steerCommit.js";
import { errorMessage } from "../../util.js";

// The stand-ins `nexus transit prove` gives the tick engine at its seams. A steered
// address runs no capsule: its "run" copies the steer's files into the workspace and
// ends at once, and its report is the steer's. A script stage runs its real script
// unless steered. A planted or control canary's judge address runs its real capsule
// through the given launcher, once; after that the canary is measured, and any later
// launch for it throws, so the engine stalls the card without a report.

/** The stall reason (after `the run did not start: `) of every launch for a measured canary. */
export const MEASURED_STOP = "nexus transit prove: the judge's verdict is measured; this canary stops here";

/**
 * A script id no process can hold: Linux pids stay below 2^22 (PID_MAX_LIMIT) and other
 * systems' below that, so stopping its group can never reach a real process.
 */
const STAND_IN_SCRIPT_PID = 4194304;

/** One canary card on the scratch board. */
export interface ProveCard {
  cardId: string;
  number: number;
  /** `<canary>` or `<canary>#<k>`. */
  name: string;
  canary: Canary;
  copy: number;
}

/** What the stand-ins saw of one card. */
interface CardRuns {
  card: ProveCard;
  /** Launches so far per address, the measured stop's excluded. */
  runs: Map<string, number>;
  /** `no steer for <address> (run <k>)`, in order. */
  noSteer: string[];
  /** Set once the judge's real capsule was launched. */
  judge: { address: string; workdir: string | null; run: LaunchedRun } | null;
  /** Launches thrown because the canary was measured. */
  stopped: number;
  /** Every address whose real script ran. */
  realScripts: Set<string>;
  /** The workspace of the card's latest launch. */
  workdir: string | null;
  /** Each path a committing steer wrote and did not commit, by path: the first reason seen. */
  leftOut: Map<string, LeftOut["reason"]>;
}

interface StandInOptions {
  preset: Preset;
  /** The scratch board's id, for each card's context ids. */
  boardId: string;
  /** The scratch project (a launch with no workspace writes here). */
  projectDir: string;
  /** Where each stand-in report is written, for the record. */
  reportsDir: string;
  fixturesDir: string | null;
  cards: readonly ProveCard[];
  live: boolean;
  /** The real launcher a judge runs on; used only with `live`. */
  liveLauncher: () => RunLauncher;
  /** The real reader a judge's report is read through; used only with `live`. */
  liveReports: () => RunReportReader;
  /** Commits a steer's files when it has `commit` (makeSteerCommitter). */
  commitSteer: SteerCommitter;
  /** Told when a judge's real capsule starts. */
  onJudge?: (card: ProveCard, address: string, run: LaunchedRun) => void;
  clock?: () => number;
}

export interface StandIns {
  launcher: RunLauncher;
  reports: RunReportReader;
  scripts: ScriptLauncher;
  checks: ConfirmCheckRunner;
  preflight: PreflightProbeFn;
  /** Per card id. */
  runs: Map<string, CardRuns>;
  /** Every real run in flight or done: judges and real scripts. */
  liveRuns(): LaunchedRun[];
}

function hex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

function sha8(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

/** `{number}` and `{card_id}` replaced. */
function fillPlaceholders(text: string, card: { cardId: string; number: number }): string {
  return text.replaceAll("{number}", String(card.number)).replaceAll("{card_id}", card.cardId);
}

/** The steer the `k`-th run (from 1) at `address` uses: the k-th written for it, the last repeating; null with none. */
function steerFor(canary: Canary, address: string, k: number): Steer | null {
  const steers = canary.steers.filter((s) => s.at === address);
  if (steers.length === 0) return null;
  return steers[Math.min(k, steers.length) - 1];
}

/** The key a roster's report store is located by. */
function rosterKey(roster: RosterRef | RunnableRoster): string {
  if (roster.kind === "manifest") return `manifest\n${roster.manifest}`;
  if (roster.kind === "installed") return `installed\n${roster.capsule}@${roster.version}`;
  return `roster\n${roster.dir}`;
}

export function createStandIns(opts: StandInOptions): StandIns {
  const { preset, cards } = opts;
  const clock = opts.clock ?? Date.now;
  const runs = new Map<string, CardRuns>();
  for (const card of cards) {
    runs.set(card.cardId, { card, runs: new Map(), noSteer: [], judge: null, stopped: 0, realScripts: new Set(), workdir: null, leftOut: new Map() });
  }
  // Each runnable address by the briefing-file hash a team launch names it with.
  const addresses = runnableAddresses(preset);
  const byHash = new Map(addresses.map((a) => [sha8(a.address), a.address]));
  // Rosters some judge uses: only their reports are located through the real reader.
  const judgeRosters = new Set<string>();
  for (const card of cards) {
    const judge = card.canary.judge;
    if (judge === null) continue;
    const at = addresses.find((a) => a.address === judge);
    if (at === undefined) continue;
    const executor = at.track?.executor ?? (at.stage.work.kind === "single" ? at.stage.work.executor : null);
    if (executor?.type === "roster") judgeRosters.add(rosterKey(executor.roster));
  }

  /** Session id → the steer its stand-in reports (null: it reports nothing). */
  const issued = new Map<string, { steer: Steer | null; card: ProveCard; address: string }>();
  const standInScripts = new Set<string>();
  const live: LaunchedRun[] = [];
  let realLauncher: RunLauncher | null = null;
  let realReader: RunReportReader | null = null;
  const launcherOf = () => (realLauncher ??= opts.liveLauncher());
  const readerOf = () => (realReader ??= opts.liveReports());
  const host = hostScriptLauncher();

  /**
   * A steer's work in `workdir`: its `write` fixtures copied, its `files` written, its
   * `patch` applied, and with `commit` its `files` and `patch` paths, less those the
   * workspace's git ignore rules match, committed through `commitSteer`. Every other
   * path it wrote is left out, and recorded on the card's `leftOut`.
   * `committable` is the launch's own workspace, null for a launch with none.
   * Throws `steer commit refused: …` when the commit is refused or its patch fails.
   */
  const applySteer = async (steer: Steer, card: ProveCard, address: string, workdir: string, committable: string | null) => {
    // `named`: the files and patch paths, the only ones a commit may take; `copied`: the write paths.
    const named: string[] = [];
    const copied: string[] = [];
    const posix = (p: string) => p.split(path.sep).join("/");
    for (const w of steer.write) {
      const rel = fillPlaceholders(w.to, card);
      const from = path.join(opts.fixturesDir ?? "", fillPlaceholders(w.from, card));
      const to = path.join(workdir, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      copied.push(posix(path.normalize(rel)));
    }
    for (const f of steer.files) {
      const rel = fillPlaceholders(f.to, card);
      const to = path.join(workdir, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, f.content);
      named.push(posix(path.normalize(rel)));
    }
    if (steer.patch !== null) {
      const rel = fillPlaceholders(steer.patch, card);
      const file = path.join(opts.fixturesDir ?? "", rel);
      const lead = steer.commit === null ? "the steer's patch" : "steer commit refused: the patch";
      let text: string;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch (err) {
        throw new Error(`${lead} fixtures/${rel} does not apply in ${workdir}: ${errorMessage(err)}`);
      }
      const res = spawnSync("git", ["apply", "--whitespace=nowarn", "--", file], { cwd: workdir, env: proveGitEnv(), encoding: "utf8" });
      if (res.error !== undefined || res.status !== 0) {
        const why = res.error?.message ?? ((res.stderr || res.stdout || "").trim().split("\n")[0] || `exit ${res.status}`);
        throw new Error(`${lead} fixtures/${rel} does not apply in ${workdir}: ${why}`);
      }
      const touched = patchPaths(text);
      if (Array.isArray(touched)) named.push(...touched);
    }
    if (steer.commit === null) return;
    try {
      const unique = [...new Set(named)];
      const written = [...new Set([...unique, ...copied])];
      const ignored = ignoredInWorkspace(workdir, written);
      if (!Array.isArray(ignored)) throw new SteerCommitRefused(`git check-ignore failed in ${workdir}: ${ignored.problem}`);
      const hit = new Set(ignored);
      const paths = unique.filter((p) => !hit.has(p));
      const committed = new Set(paths);
      const leftOut: LeftOut[] = written
        .filter((p) => !committed.has(p))
        .map((p) => ({ path: p, reason: hit.has(p) ? "git-ignored" : "write" }));
      const seen = runs.get(card.cardId)?.leftOut;
      if (seen !== undefined) for (const l of leftOut) if (!seen.has(l.path)) seen.set(l.path, l.reason);
      await opts.commitSteer({ card, address, workdir: committable, message: fillPlaceholders(steer.commit, card), paths, leftOut });
    } catch (err) {
      if (err instanceof SteerCommitRefused) throw new Error(`steer commit refused: ${err.message}`);
      throw err;
    }
  };

  const summaryOf = (steer: Steer, card: ProveCard) => steer.summary ?? `canary ${card.name}: steered ${steer.outcome}`;

  /** A run that runs nothing and ends on the next turn: exit 0 with a steer, exit 1 without one. */
  const standIn = (team: boolean, card: ProveCard, address: string, steer: Steer | null, k: number): LaunchedRun => {
    const sessionId = `ses_${hex(16)}`;
    issued.set(sessionId, { steer, card, address });
    const now = clock();
    const session: RunSession = { member: null, entry: true, sessionId, recordsDir: null, workdirRoot: null, capsule: null, version: null };
    const firstError = steer === null ? `canary ${card.name} has no steer for ${address} (run ${k})` : null;
    const ended = new Promise<RunEnd>((resolve) => {
      setImmediate(() => resolve({ exitCode: steer === null ? 1 : 0, signal: null, firstError, stoppedByTransit: null, endedAt: clock() }));
    });
    return {
      runId: team ? { formationId: `frm_${hex(16)}` } : { sessionId },
      sessions: [session],
      reportSessionId: sessionId,
      taskId: null,
      deadlineEnforcedBy: "mur",
      readiness: { startedAt: now, readyAt: now },
      ended,
      stop: async () => undefined,
    };
  };

  /** The run for a launch at (card, address): the stand-in, the judge's real capsule, or a throw for a measured canary. */
  const launch = async (state: CardRuns, address: string, workdir: string | null, team: boolean, real: () => Promise<LaunchedRun>): Promise<LaunchedRun> => {
    const { card } = state;
    if (state.judge !== null) {
      state.stopped++;
      throw new Error(MEASURED_STOP);
    }
    const k = (state.runs.get(address) ?? 0) + 1;
    state.runs.set(address, k);
    state.workdir = workdir;
    if (opts.live && card.canary.judge === address) {
      const run = await real();
      state.judge = { address, workdir, run };
      live.push(run);
      opts.onJudge?.(card, address, run);
      return run;
    }
    const steer = steerFor(card.canary, address, k);
    if (steer === null) state.noSteer.push(`no steer for ${address} (run ${k})`);
    else await applySteer(steer, card, address, workdir ?? opts.projectDir, workdir);
    return standIn(team, card, address, steer, k);
  };

  const stateOf = (cardId: string): CardRuns => {
    const state = runs.get(cardId);
    if (state === undefined) throw new Error(`nexus transit prove: card ${cardId} is not a canary of this run`);
    return state;
  };

  // Context id → (card, address), for single-capsule launches.
  const contexts = new Map<string, { cardId: string; address: string }>();
  const contextOf = async (contextId: string): Promise<{ cardId: string; address: string } | undefined> => {
    if (contexts.size === 0) {
      const { transitContextId } = await import("../run/contextId.js");
      for (const card of cards) for (const a of addresses) contexts.set(transitContextId(opts.boardId, card.cardId, a.address), { cardId: card.cardId, address: a.address });
    }
    return contexts.get(contextId);
  };

  const launcher: RunLauncher = {
    async launchSingle(req: SingleLaunchRequest) {
      const found = await contextOf(req.contextId);
      if (found === undefined) throw new Error(`nexus transit prove: no canary card runs under context ${req.contextId}`);
      return launch(stateOf(found.cardId), found.address, req.workdir, false, () => launcherOf().launchSingle(req));
    },
    async launchFormation(req: FormationLaunchRequest) {
      const base = path.basename(req.briefingFile);
      const cardId = base.slice(0, 36);
      const address = byHash.get(base.slice(37, 45));
      if (address === undefined) throw new Error(`nexus transit prove: no canary address matches the briefing file ${base}`);
      // A mur roster never has a workspace (the preset refuses one): its steer writes into the project.
      return launch(stateOf(cardId), address, null, true, () => launcherOf().launchFormation(req));
    },
  };

  const reports: RunReportReader = {
    async locate(roster, projectDir): Promise<ReportLocation> {
      if (opts.live && judgeRosters.has(rosterKey(roster))) return readerOf().locate(roster, projectDir);
      return { stateDir: opts.reportsDir };
    },
    async read(location, sessionId): Promise<ReportRead> {
      const known = issued.get(sessionId);
      if (known === undefined) {
        if (!opts.live) return { state: "no-store", problem: `nexus transit prove: session ${sessionId} is not a stand-in, and no live run was asked for` };
        return readerOf().read(location, sessionId);
      }
      const file = path.join(opts.reportsDir, `${sessionId}.json`);
      if (known.steer === null) {
        const report: CapsuleReport = { state: "never-reported", sessionId, path: file };
        return { state: "never-reported", report };
      }
      const { steer, card } = known;
      const report: CapsuleReport = {
        state: "concluded",
        sessionId,
        path: file,
        capsule: `nexus-transit-prove/${card.name}`,
        outcome: steer.outcome,
        summary: summaryOf(steer, card),
        deliverables: steer.deliverables.map((d) => ({ name: d.name, kind: d.kind, uri: fillPlaceholders(d.uri, card) })),
        notesFor: steer.notesFor.map((n) => ({ stage: n.stage, body: n.body })),
        reportedAt: new Date(clock()),
        revision: 1,
        superseded: [],
        supersededCount: 0,
        notes: [],
        progressCount: 0,
        lastProgressAt: undefined,
      };
      fs.mkdirSync(opts.reportsDir, { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ ...report, at: known.address }, null, 2)}\n`);
      return { state: "concluded", report };
    },
  };

  const scripts: ScriptLauncher = {
    async launch(req) {
      const cardId = req.env.card_id;
      const state = cardId === undefined ? undefined : runs.get(cardId);
      if (state === undefined) return host.launch(req);
      const address = addressOf(req.env.stage ?? "", req.env.track ?? null);
      if (state.judge !== null) {
        state.stopped++;
        throw new Error(MEASURED_STOP);
      }
      const k = (state.runs.get(address) ?? 0) + 1;
      state.runs.set(address, k);
      const workdir = req.env.workspace !== undefined && req.env.workspace !== "" ? req.env.workspace : req.cwd;
      state.workdir = workdir;
      const steer = steerFor(state.card.canary, address, k);
      if (steer === null) {
        state.realScripts.add(address);
        const run = await host.launch(req);
        live.push(run);
        return run;
      }
      await applySteer(steer, state.card, address, workdir, workdir);
      const deliverablesFile = req.env.TRANSIT_DELIVERABLES;
      if (deliverablesFile !== undefined && steer.deliverables.length > 0) {
        fs.appendFileSync(deliverablesFile, steer.deliverables.map((d) => `${d.kind} ${fillPlaceholders(d.uri, state.card)}\n`).join(""));
      }
      const summary = summaryOf(steer, state.card);
      fs.mkdirSync(path.dirname(req.outputFile), { recursive: true, mode: 0o700 });
      fs.appendFileSync(req.outputFile, `${summary}\n`, { mode: 0o600 });
      const scriptId = `scr_${STAND_IN_SCRIPT_PID}_${hex(4)}`;
      standInScripts.add(scriptId);
      const failed = steer.outcome !== "success";
      const ended = new Promise<ScriptEnd>((resolve) => {
        setImmediate(() =>
          resolve({
            exitCode: failed ? 1 : 0,
            signal: null,
            firstError: failed ? summary : null,
            stoppedByTransit: null,
            endedAt: clock(),
            stderr: failed ? summary : "",
          }),
        );
      });
      const run: LaunchedScript = {
        runId: { scriptId },
        sessions: [],
        reportSessionId: null,
        taskId: null,
        deadlineEnforcedBy: "transit",
        readiness: null,
        ended,
        stop: async () => undefined,
        outputFile: req.outputFile,
        pid: STAND_IN_SCRIPT_PID,
      };
      return run;
    },
    async stop(scriptId) {
      if (standInScripts.has(scriptId)) return { ended: true, line: `${scriptId} was a stand-in and ran nothing` };
      return host.stop(scriptId);
    },
  };

  // A card waits at an external_confirmation stage until a person step's event arrives.
  const checks: ConfirmCheckRunner = async () => ({ exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "" });
  const preflight: PreflightProbeFn = async () => ({ ok: true }) as const;

  return {
    launcher,
    reports,
    scripts,
    checks,
    preflight,
    runs,
    liveRuns: () => [...live],
  };
}

