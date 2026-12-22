// An in-process RunLauncher for the tick engine's tests. It records every
// request, and each run ends only when the test says so: `end(i, …)`.
import type {
  FormationLaunchRequest,
  LaunchStamps,
  LaunchedRun,
  LaunchedRunId,
  RunEnd,
  RunLauncher,
  RunSession,
  SingleLaunchRequest,
} from "../../src/transit/run/index.js";

/**
 * `reportSessionId` is the run's own session for a single capsule, and the entry member's (`ses_e…`) for a formation.
 * `sessions` is what the launch returned as `LaunchedRun.sessions`.
 */
export type FakeLaunch =
  | { kind: "single"; request: SingleLaunchRequest; runId: LaunchedRunId; reportSessionId: string; sessions: RunSession[]; stopped: boolean; ended: boolean }
  | { kind: "formation"; request: FormationLaunchRequest; runId: LaunchedRunId; reportSessionId: string; sessions: RunSession[]; stopped: boolean; ended: boolean };

export interface FakeLauncher extends RunLauncher {
  /** Every launch, in order; a refused launch is recorded too, with `runId` of the run it would have been. */
  readonly launches: FakeLaunch[];
  /** Ends run `runIndex` (an index into `launches`). Defaults: exit 0, no signal, no error. */
  end(runIndex: number, end?: Partial<RunEnd>): void;
  /** Ends every run still going with `end`. */
  endAll(end?: Partial<RunEnd>): void;
  /** The next launch rejects with `err`. */
  failNext(err: Error): void;
  /** Launches whose run has not ended. */
  running(): number[];
}

interface Pending {
  resolve: (end: RunEnd) => void;
  launch: FakeLaunch;
}

export function hex32(n: number): string {
  return n.toString(16).padStart(32, "0");
}

export function fakeLauncher(
  opts: {
    deadlineEnforcedBy?: "mur" | "transit";
    /** Runs at each launch, before it is recorded: what the run does in its workdir as it starts. */
    onLaunch?: (request: SingleLaunchRequest | FormationLaunchRequest) => void | Promise<void>;
    /** Read on entry to each launch, before `onLaunch`, for its `readiness.startedAt`. Default `Date.now`. */
    clock?: () => number;
    /** `readiness.readyAt - readiness.startedAt` of every launch. Default 0. */
    launchMs?: number;
    /** The runtime pid each launch reports (`LaunchedRun.pid`), by launch index; default none. */
    pidOf?: (runIndex: number) => number;
    /**
     * The roster names of a formation's members other than its entry (`lead`), in order. Member i
     * (from 0) of launch n gets session `ses_p<i in hex><hex32(n) without its first 2 digits>`,
     * distinct from every other id the fake hands out. Default none.
     */
    members?: string[];
    /** The `recordsDir` each session reports. Default `/fake/records/<session>`, which does not exist. */
    recordsDir?: (sessionId: string) => string | null;
  } = {},
): FakeLauncher {
  const recordsDir = opts.recordsDir ?? ((sessionId: string) => `/fake/records/${sessionId}`);
  const launches: FakeLaunch[] = [];
  const pending = new Map<number, Pending>();
  let failure: Error | null = null;

  const finish = (index: number, end: Partial<RunEnd>) => {
    const p = pending.get(index);
    if (p === undefined) throw new Error(`fake run ${index} is not running`);
    pending.delete(index);
    p.launch.ended = true;
    p.resolve({ exitCode: 0, signal: null, firstError: null, stoppedByTransit: null, endedAt: Date.now(), ...end });
  };

  const clock = opts.clock ?? Date.now;
  const stamps = (): LaunchStamps => {
    const startedAt = clock();
    return { startedAt, readyAt: startedAt + (opts.launchMs ?? 0) };
  };

  const start = (launch: FakeLaunch, readiness: LaunchStamps): LaunchedRun => {
    const index = launches.length - 1;
    const ended = new Promise<RunEnd>((resolve) => pending.set(index, { resolve, launch }));
    return {
      ...(opts.pidOf === undefined ? {} : { pid: opts.pidOf(index) }),
      runId: launch.runId,
      sessions: launch.sessions.map((s) => ({ ...s })),
      reportSessionId: launch.reportSessionId,
      taskId: launch.kind === "single" ? `tsk_fake${index}` : null,
      deadlineEnforcedBy: opts.deadlineEnforcedBy ?? "mur",
      readiness,
      ended,
      async stop() {
        launch.stopped = true;
        if (pending.has(index)) finish(index, { exitCode: 143, stoppedByTransit: "stop" });
        await ended;
      },
    };
  };

  const takeFailure = (): void => {
    if (failure !== null) {
      const err = failure;
      failure = null;
      throw err;
    }
  };

  return {
    launches,
    async launchSingle(request) {
      const readiness = stamps();
      await opts.onLaunch?.(request);
      const sessionId = `ses_${hex32(launches.length + 1)}`;
      const session: RunSession = {
        member: null,
        entry: true,
        sessionId,
        recordsDir: recordsDir(sessionId),
        workdirRoot: request.workdir,
        capsule: request.installed?.name ?? "fake-capsule",
        version: request.installed?.version ?? "0.0.0",
      };
      const launch: FakeLaunch = { kind: "single", request, runId: { sessionId }, reportSessionId: sessionId, sessions: [session], stopped: false, ended: false };
      launches.push(launch);
      takeFailure();
      return start(launch, readiness);
    },
    async launchFormation(request) {
      const readiness = stamps();
      await opts.onLaunch?.(request);
      const n = launches.length + 1;
      const formationId = `frm_${hex32(n)}`;
      // Distinct from every ses_ and frm_ id the fake hands out.
      const entryId = `ses_e${hex32(n).slice(1)}`;
      const sessions: RunSession[] = [
        // The entry member works in its --workdir, else in the roster's directory, as mur says on its readiness line.
        { member: "lead", entry: true, sessionId: entryId, recordsDir: recordsDir(entryId), workdirRoot: request.workdir ?? request.rosterDir, capsule: "fake-lead", version: "0.0.0" },
        ...(opts.members ?? []).map((member, i): RunSession => {
          const sessionId = `ses_p${i.toString(16)}${hex32(n).slice(2)}`;
          return {
            member,
            entry: false,
            sessionId,
            recordsDir: recordsDir(sessionId),
            workdirRoot: `/fake/formations/${formationId}/${member}`,
            capsule: `fake-${member}`,
            version: "0.0.0",
          };
        }),
      ];
      const launch: FakeLaunch = { kind: "formation", request, runId: { formationId }, reportSessionId: entryId, sessions, stopped: false, ended: false };
      launches.push(launch);
      takeFailure();
      return start(launch, readiness);
    },
    end(runIndex, end = {}) {
      finish(runIndex, end);
    },
    endAll(end = {}) {
      for (const index of [...pending.keys()]) finish(index, end);
    },
    failNext(err) {
      failure = err;
    },
    running() {
      return [...pending.keys()];
    },
  };
}
