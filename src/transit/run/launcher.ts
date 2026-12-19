import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";

import {
  launchFormation,
  listRunningCapsules,
  sendTask,
  spawnCapsule,
  spawnInstalledCapsule,
  type CapsuleRecord,
  type InstalledCapsule,
  type LaunchedFormation,
  type LaunchOptions,
  type LaunchResult,
} from "murmur-sdk-ts";
import { parse as parseYaml } from "yaml";
import { errorMessage } from "../../util.js";

// Launching one run (ADR 0017 d). A single capsule is `mur run --manifest`, or
// `mur run --capsule --capsule-version` for an installed one, with its
// workspace, context id and deadline, and then its briefing as one A2A task
// under the same context id. A multi-member stage is `mur run --roster`
// with the briefing file as its task. Either way the run's end is read from the
// launched process's exit, which only this process can see: mur reports no
// ended session's status in machine-readable form.

interface SingleLaunchCommon {
  /** The `--workdir`, or null for no workspace. */
  workdir: string | null;
  contextId: string;
  deadlineSecs: number;
  briefing: string;
}

/**
 * A single capsule by manifest (absolute path) or by installed coordinate. mur
 * finds an installed capsule in `<workdir>/.murmur/artifacts` (its own cwd's
 * without a workdir), then in `~/.murmur/artifacts`.
 */
export type SingleLaunchRequest = SingleLaunchCommon &
  ({ manifestPath: string; installed?: undefined } | { installed: InstalledCapsule; manifestPath?: undefined });

/** What mur says when it refuses `--deadline` for a capsule that is not an agent (`E-IO-003`). */
export const DEADLINE_NEEDS_AGENT = "--deadline requires an agent capsule";

export interface FormationLaunchRequest {
  /** The directory holding roster.yaml. */
  rosterDir: string;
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
  /** The roster name; null for a single capsule. */
  member: string | null;
  /** True for the session whose report decides the run: a single capsule's own, a team's entry member. */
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
   * The capsule sessions the run started: a single capsule's one, or a team's entry member first
   * and then every other member in formation-line order. Empty for a script.
   */
  sessions: RunSession[];
  /**
   * The session whose task report decides the run: a single capsule's own session, a
   * formation's entry member's. Transit reads the report by this id only. Null for a
   * script, which files no report.
   */
  reportSessionId: string | null;
  /** The A2A task the briefing became; null for a formation, whose task is `--task`. */
  taskId: string | null;
  /** `transit` when the capsule has no `inference:` block, so mur takes no `--deadline` and transit sends SIGTERM at it. */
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
  launchSingle(req: SingleLaunchRequest): Promise<LaunchedRun>;
  launchFormation(req: FormationLaunchRequest): Promise<LaunchedRun>;
}

export type RunLaunchFailure = "task-refused";

/** A run that started and was ended again before it took its task. */
export class RunLaunchError extends Error {
  readonly reason: RunLaunchFailure;
  readonly sessionId: string | null;

  constructor(reason: RunLaunchFailure, message: string, opts: { sessionId?: string | null; cause?: unknown } = {}) {
    super(message, { cause: opts.cause });
    this.name = "RunLaunchError";
    this.reason = reason;
    this.sessionId = opts.sessionId ?? null;
  }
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

/**
 * Whether mur accepts `--deadline` for this manifest: false only when it parses
 * as YAML and has no top-level `inference` key, since mur refuses a deadline
 * for a capsule that is not an agent (`E-IO-003`). Anything else is mur's to judge.
 */
export function manifestTakesDeadline(manifestPath: string): boolean {
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(manifestPath, "utf8"));
  } catch {
    return true;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return true;
  return "inference" in parsed;
}

/** The members a roster.yaml declares, at least 1: the capsules its run reserves (ADR 0016). Throws when it cannot be read. */
export function declaredMemberCount(rosterFile: string): number {
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(rosterFile, "utf8"));
  } catch (err) {
    throw new Error(`cannot read the members of ${rosterFile}: ${errorMessage(err)}`);
  }
  const members = typeof parsed === "object" && parsed !== null ? (parsed as { members?: unknown }).members : undefined;
  if (!Array.isArray(members)) throw new Error(`${rosterFile} declares no members list`);
  return Math.max(1, members.length);
}

export interface RosterEntryMember {
  name: string;
  /** The full coordinate, e.g. `local/demo-lead`. */
  capsule: string;
  /** Exact. */
  version: string;
}

/**
 * The one member of `rosterFile` marked `entry: true`: the member whose task report decides a
 * formation's run. Throws an Error naming the file and what is wrong.
 */
export function rosterEntryMember(rosterFile: string): RosterEntryMember {
  const fail = (why: string): never => {
    throw new Error(`cannot read the entry member of ${rosterFile}: ${why}`);
  };
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(rosterFile, "utf8"));
  } catch (err) {
    fail(errorMessage(err));
  }
  const members = typeof parsed === "object" && parsed !== null ? (parsed as { members?: unknown }).members : undefined;
  if (!Array.isArray(members)) return fail("it declares no members list");
  const entries = members.filter(
    (m): m is Record<string, unknown> => typeof m === "object" && m !== null && (m as { entry?: unknown }).entry === true,
  );
  if (entries.length === 0) return fail("no member is marked entry: true");
  if (entries.length > 1) return fail(`members ${entries.map((m) => String(m.name)).join(", ")} are each marked entry: true`);
  const entry = entries[0];
  const name = String(entry.name);
  if (typeof entry.capsule !== "string" || entry.capsule === "") return fail(`the entry member ${name} has no capsule`);
  if (typeof entry.version === "number") return fail(`the entry member ${name}'s version is not a string; quote it`);
  if (typeof entry.version !== "string" || entry.version === "") return fail(`the entry member ${name} has no version`);
  return { name, capsule: entry.capsule, version: entry.version };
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
 * Sends a launched single capsule its briefing and returns the run. Without
 * `takesDeadline`, transit sends SIGTERM at the deadline itself.
 */
async function sendBriefing(
  launched: LaunchResult,
  readiness: LaunchStamps,
  req: SingleLaunchRequest,
  takesDeadline: boolean,
  opts: { murBinary?: string; sendTimeoutMs: number; clock: () => number },
): Promise<LaunchedRun> {
  const child = launched.process;
  let stoppedBy: RunEnd["stoppedByTransit"] = null;
  let timer: NodeJS.Timeout | null = null;
  const ended = watchEnd(child, () => launched.stderr.buffered, () => stoppedBy, opts.clock).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
  if (!takesDeadline) {
    timer = setTimeout(() => {
      stoppedBy ??= "deadline";
      terminate(child);
    }, req.deadlineSecs * 1000);
  }

  let token: string | undefined;
  let recordsDir: string | null = null;
  try {
    const running = await listRunningCapsules(opts.murBinary === undefined ? undefined : { murBinary: opts.murBinary });
    const record = running.capsules.get(launched.sessionId);
    token = record?.doorToken;
    recordsDir = record?.recordsDir ?? null;
  } catch {
    // No listing: send without a token. An authenticated door then refuses, and that refusal is the reason.
    // The session's records directory is then unknown.
  }
  let taskId: string;
  try {
    taskId = await sendTask(launched.url, req.briefing, {
      contextId: req.contextId,
      ...(token === undefined ? {} : { token }),
      timeoutMs: opts.sendTimeoutMs,
    });
  } catch (err) {
    stoppedBy ??= "stop";
    terminate(child);
    await ended;
    const message = errorMessage(err);
    throw new RunLaunchError("task-refused", `${launched.sessionId} did not take its briefing: ${message}`, {
      sessionId: launched.sessionId,
      cause: err,
    });
  }
  return {
    pid: child.pid ?? null,
    runId: { sessionId: launched.sessionId },
    sessions: [
      {
        member: null,
        entry: true,
        sessionId: launched.sessionId,
        recordsDir,
        workdirRoot: req.workdir,
        capsule: launched.name,
        version: launched.version,
      },
    ],
    reportSessionId: launched.sessionId,
    taskId,
    deadlineEnforcedBy: takesDeadline ? "mur" : "transit",
    readiness,
    ended,
    async stop() {
      stoppedBy ??= "stop";
      terminate(child);
      await ended;
    },
  };
}

/**
 * A launched team's sessions: its entry member from the readiness line, then each peer from the
 * formation line. The SDK's formation launch lists no capsule, so a peer's records directory and
 * capsule come from one `mur ps --json` read, made only when there are peers. A failed read leaves
 * them null; it never fails the launch.
 */
async function formationSessions(formation: LaunchedFormation, rosterDir: string, murBinary: string | undefined): Promise<RunSession[]> {
  const entry = formation.entry;
  const sessions: RunSession[] = [
    {
      member: entry.name,
      entry: true,
      sessionId: entry.sessionId,
      recordsDir: entry.recordsDir,
      workdirRoot: rosterDir,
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
  /** Bound on the A2A send of a single capsule's briefing. */
  sendTimeoutMs?: number;
  clock?: () => number;
}

/** The RunLauncher over murmur-sdk-ts. Every run is launched detached, so it outlives a driver that is stopped hard. */
export function sdkRunLauncher(opts: SdkRunLauncherOptions = {}): RunLauncher {
  const clock = opts.clock ?? Date.now;
  const sendTimeoutMs = opts.sendTimeoutMs ?? 30_000;
  const brief = (launched: LaunchResult, readiness: LaunchStamps, req: SingleLaunchRequest, takesDeadline: boolean) =>
    sendBriefing(launched, readiness, req, takesDeadline, { ...(opts.murBinary === undefined ? {} : { murBinary: opts.murBinary }), sendTimeoutMs, clock });
  return {
    async launchSingle(req) {
      const base: LaunchOptions = {
        ...(req.workdir === null ? {} : { workdir: req.workdir }),
        context: req.contextId,
        detached: true,
        ...(opts.murBinary === undefined ? {} : { murBinary: opts.murBinary }),
      };
      if (req.installed === undefined) {
        const takesDeadline = manifestTakesDeadline(req.manifestPath);
        const startedAt = clock();
        const launched = await spawnCapsule(req.manifestPath, { ...base, ...(takesDeadline ? { deadline: req.deadlineSecs } : {}) });
        const readyAt = clock();
        return brief(launched, { startedAt, readyAt }, req, takesDeadline);
      }
      // Whether an installed capsule is an agent is read from mur's refusal, not from the artifact in its store.
      let launched: LaunchResult;
      let takesDeadline = true;
      let startedAt = clock();
      try {
        launched = await spawnInstalledCapsule(req.installed, { ...base, deadline: req.deadlineSecs });
      } catch (err) {
        if (!(err instanceof Error) || !err.message.includes(DEADLINE_NEEDS_AGENT)) throw err;
        takesDeadline = false;
        startedAt = clock();
        launched = await spawnInstalledCapsule(req.installed, base);
      }
      const readyAt = clock();
      return brief(launched, { startedAt, readyAt }, req, takesDeadline);
    },

    async launchFormation(req) {
      const startedAt = clock();
      const formation = await launchFormation(req.rosterDir, {
        task: req.briefingFile,
        deadline: req.deadlineSecs,
        detached: true,
        ...(opts.murBinary === undefined ? {} : { murBinary: opts.murBinary }),
      });
      const readyAt = clock();
      const sessions = await formationSessions(formation, req.rosterDir, opts.murBinary);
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
