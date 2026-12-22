import type { ChildProcess } from "node:child_process";

import { launchFormation, listRunningCapsules, type CapsuleRecord, type LaunchedFormation } from "murmur-sdk-ts";
import { readRoster, type RosterMember } from "../preset/rosterMembers.js";

// Launching one run (ADR 0022): every model stage is `mur run --roster` with the briefing file as
// its task, the card's workspace as its entry member's `--workdir` and the card's context id as
// its `--context`. The run's end is read from the launched process's exit, which only this process
// can see: mur reports no ended session's status in machine-readable form.

export interface FormationLaunchRequest {
  /** The directory holding roster.yaml. */
  rosterDir: string;
  /** The entry member's `--workdir`, or null for no workspace: it then works in the roster's directory. */
  workdir: string | null;
  /** The entry member's `--context`: the card's conversation at this address. */
  contextId: string;
  deadlineSecs: number;
  /** Absolute path of the file holding the briefing; mur reads a `--task` naming an existing file as that file. */
  briefingFile: string;
}

export interface RunEnd {
  /** Null when the process ended by a signal. */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** The first captured stderr line that starts with `error[E-`. */
  firstError: string | null;
  /** Set when transit ended the run: at its deadline, or by `stop()`. */
  stoppedByTransit: "deadline" | "stop" | null;
  /** Epoch ms. */
  endedAt: number;
}

export type LaunchedRunId =
  | { sessionId: string; formationId?: undefined; scriptId?: undefined }
  | { formationId: string; sessionId?: undefined; scriptId?: undefined }
  | { scriptId: string; sessionId?: undefined; formationId?: undefined };

/**
 * When a capsule or team launch began and when it was ready, as epoch ms on the
 * launcher's clock. `startedAt` is read just before the SDK spawn call whose result
 * became the run; `readyAt` just after it resolved (mur's readiness line plus the
 * SDK's one `mur ps --json` containment read), before anything is sent to the capsule.
 */
export interface LaunchStamps {
  startedAt: number;
  readyAt: number;
}

/**
 * One capsule session a run started, as recorded on its `capsule-spawned` or
 * `formation-start` event. Every path is as mur printed it; nexus computes none.
 */
export interface RunSession {
  /** The roster name; null in a run recorded before ADR 0022 by a single capsule. */
  member: string | null;
  /** True for the session whose report decides the run: the team's entry member. */
  entry: boolean;
  sessionId: string;
  /** The records directory as mur named it (its trace.jsonl is inside); null when mur did not say. */
  recordsDir: string | null;
  /** The directory `mur trace show --workdir` takes to find this session; null when there is none. */
  workdirRoot: string | null;
  capsule: string | null;
  version: string | null;
}

export interface LaunchedRun {
  runId: LaunchedRunId;
  /**
   * The capsule sessions the run started: a team's entry member first and then every other
   * member in formation-line order. Empty for a script.
   */
  sessions: RunSession[];
  /**
   * The session whose task report decides the run: the formation's entry member's. Transit reads the report by this id only. Null for a
   * script, which files no report.
   */
  reportSessionId: string | null;
  /** Null: a formation's task is `--task`. Kept so run records written before ADR 0022 still read. */
  taskId: string | null;
  /** `mur` for a formation, which takes `--deadline`; `transit` for a script, which transit ends at its deadline. */
  deadlineEnforcedBy: "mur" | "transit";
  /** The launch's start and ready marks; null for a script, which has no readiness. */
  readiness: LaunchStamps | null;
  /** Resolves once the launched process has exited. Never rejects. */
  ended: Promise<RunEnd>;
  /** Ends the run with SIGTERM and waits for it to exit. */
  stop(): Promise<void>;
  /** The launched mur runtime's pid: the root of the process tree its cgroups are measured from (ADR 0018). */
  pid?: number | null;
}

export interface RunLauncher {
  launchFormation(req: FormationLaunchRequest): Promise<LaunchedRun>;
}

const ERROR_LINE = /^(?:\[[^\]]*\]\s*)?(error\[E-.*)$/;

/** The first line starting `error[E-`, after any `[member] ` prefix mur puts on a formation peer's lines. */
export function firstErrorLine(lines: readonly string[]): string | null {
  for (const line of lines) {
    const match = ERROR_LINE.exec(line.trim());
    if (match) return match[1];
  }
  return null;
}

/** The members a roster.yaml declares, at least 1: the capsules its run reserves (ADR 0016). Throws RosterReadError when it cannot be read. */
export function declaredMemberCount(rosterFile: string): number {
  return Math.max(1, readRoster(rosterFile).members.length);
}

/** The lead of a formation: a `source:` member or an installed one. */
export type RosterEntryMember = RosterMember;

/**
 * The one member of `rosterFile` marked `entry: true`: the member whose task report decides a
 * formation's run. Throws RosterReadError naming the file, the member and what is wrong.
 */
export function rosterEntryMember(rosterFile: string): RosterEntryMember {
  return readRoster(rosterFile).entry;
}

/** Watches `child` to its end. Registered after the SDK's stderr follower, so `stderr()` is complete when it runs. */
function watchEnd(
  child: ChildProcess,
  stderr: () => readonly string[],
  stoppedBy: () => RunEnd["stoppedByTransit"],
  clock: () => number,
): Promise<RunEnd> {
  return new Promise((resolve) => {
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) =>
      resolve({ exitCode, signal, firstError: firstErrorLine(stderr()), stoppedByTransit: stoppedBy(), endedAt: clock() });
    if (child.exitCode !== null || child.signalCode !== null) {
      finish(child.exitCode, child.signalCode);
      return;
    }
    child.once("close", (code, signal) => finish(code, signal));
  });
}

function terminate(child: ChildProcess): void {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

/**
 * A launched team's sessions: its entry member from the readiness line, then each peer from the
 * formation line. The SDK's formation launch lists no capsule, so a peer's records directory and
 * capsule come from one `mur ps --json` read, made only when there are peers. A failed read leaves
 * them null; it never fails the launch.
 */
async function formationSessions(formation: LaunchedFormation, murBinary: string | undefined): Promise<RunSession[]> {
  const entry = formation.entry;
  const sessions: RunSession[] = [
    {
      member: entry.name,
      entry: true,
      sessionId: entry.sessionId,
      recordsDir: entry.recordsDir,
      workdirRoot: entry.workdir,
      capsule: entry.capsuleName,
      version: entry.capsuleVersion,
    },
  ];
  if (formation.peers.length === 0) return sessions;
  let listed: Map<string, CapsuleRecord> | null = null;
  try {
    listed = (await listRunningCapsules(murBinary === undefined ? undefined : { murBinary })).capsules;
  } catch {
    // No listing: every peer's records directory and capsule stay unknown.
  }
  for (const peer of formation.peers) {
    const record = listed?.get(peer.sessionId);
    sessions.push({
      member: peer.name,
      entry: false,
      sessionId: peer.sessionId,
      recordsDir: record?.recordsDir ?? null,
      workdirRoot: peer.workdir,
      capsule: record?.capsuleName ?? null,
      version: record?.capsuleVersion ?? null,
    });
  }
  return sessions;
}

export interface SdkRunLauncherOptions {
  murBinary?: string;
  clock?: () => number;
}

/** The RunLauncher over murmur-sdk-ts. Every run is launched detached, so it outlives a driver that is stopped hard. */
export function sdkRunLauncher(opts: SdkRunLauncherOptions = {}): RunLauncher {
  const clock = opts.clock ?? Date.now;
  return {
    async launchFormation(req) {
      const startedAt = clock();
      const formation = await launchFormation(req.rosterDir, {
        ...(req.workdir === null ? {} : { workdir: req.workdir }),
        context: req.contextId,
        task: req.briefingFile,
        deadline: req.deadlineSecs,
        detached: true,
        ...(opts.murBinary === undefined ? {} : { murBinary: opts.murBinary }),
      });
      const readyAt = clock();
      const sessions = await formationSessions(formation, opts.murBinary);
      const child = formation.process;
      let stoppedBy: RunEnd["stoppedByTransit"] = null;
      const ended = watchEnd(child, () => formation.stderr.buffered, () => stoppedBy, clock);
      return {
        pid: child.pid ?? null,
        runId: { formationId: formation.formationId },
        sessions,
        reportSessionId: formation.entry.sessionId,
        taskId: null,
        deadlineEnforcedBy: "mur",
        readiness: { startedAt, readyAt },
        ended,
        async stop() {
          // SIGTERM to the launcher ends the formation, as `mur stop` does at its core.
          stoppedBy ??= "stop";
          terminate(child);
          await ended;
        },
      };
    },
  };
}
