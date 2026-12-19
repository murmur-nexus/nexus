import type { TickEngine } from "./engine.js";
import type { TickEntry, TickReport } from "./report.js";
import { errorMessage } from "../../util.js";

// The three ways a driver runs the engine: one pass (`tick`), until the board
// is quiet (`run`), and until stopped (`daemon`). Each one reaps every run it
// launched before it returns: only the launching process can read a run's exit.
// Given a `notify` pass, each runs it after every tick and the drain, and
// adds its entries to that report; then the
// `subscriptions` pass, given the tick's or drain's own report. Given a `commit`, each then commits what the tick or drain wrote to
// the board's history, before reporting it, so the commit carries both passes'
// events too.

export const DEFAULT_INTERVAL_SECS = 5;
/** The longest a daemon waits after a tick that threw. */
export const MAX_BACKOFF_MS = 60_000;

export interface LoopOptions {
  onReport: (report: TickReport) => void;
  /** Seconds between ticks while nothing ends sooner. Default DEFAULT_INTERVAL_SECS. */
  intervalSecs?: number;
  /** Aborting stops the loop: it then waits for the runs in flight and reaps them. */
  signal?: AbortSignal;
  /** Awaited after every tick that returned and after the drain; its entries are added to that report. */
  notify?: () => Promise<TickEntry[]>;
  /**
   * Awaited after `notify` and before `commit`, given the tick's or drain's own report (without
   * the notify pass's entries): queues the board's events for its subscribers. Its entries are
   * added to that report; a rejection adds one warning, stage `subscribers`.
   */
  subscriptions?: (report: TickReport) => Promise<TickEntry[]>;
  /** Awaited after `notify`, before the report: commits the tick's board writes. Its entries are added to that report. */
  commit?: () => Promise<TickEntry[]>;
}

/** `report` with the notify pass's entries added; a pass that rejects adds one warning. */
async function withNotify(report: TickReport, notify: LoopOptions["notify"]): Promise<TickReport> {
  if (notify === undefined) return report;
  let extra: TickEntry[];
  try {
    extra = await notify();
  } catch (err) {
    extra = [{ kind: "warning", stage: "notify", message: `the notify pass failed: ${errorMessage(err)}` }];
  }
  return { entries: [...report.entries, ...extra], idle: report.idle };
}

/** `into` with the subscription pass's entries for `report` added; a pass that rejects adds one warning. */
async function withSubscriptions(into: TickReport, report: TickReport, subscriptions: LoopOptions["subscriptions"]): Promise<TickReport> {
  if (subscriptions === undefined) return into;
  let extra: TickEntry[];
  try {
    extra = await subscriptions(report);
  } catch (err) {
    extra = [{ kind: "warning", stage: "subscribers", message: `the subscription pass failed: ${errorMessage(err)}` }];
  }
  return { entries: [...into.entries, ...extra], idle: into.idle };
}

/**
 * `report` with the commit's entries added; a commit that rejects adds one
 * warning, and what it would have committed is carried by the next commit.
 */
async function withCommit(report: TickReport, commit: LoopOptions["commit"]): Promise<TickReport> {
  if (commit === undefined) return report;
  let extra: TickEntry[];
  try {
    extra = await commit();
  } catch (err) {
    extra = [
      {
        kind: "warning",
        stage: "commit",
        message: `the board commit failed: ${errorMessage(err)}; the next commit carries these changes`,
      },
    ];
  }
  return { entries: [...report.entries, ...extra], idle: report.idle };
}

/** A tick's or drain's report, after its notify pass, its subscription pass and its commit. */
async function settle(report: TickReport, opts: Pick<LoopOptions, "notify" | "subscriptions" | "commit">): Promise<TickReport> {
  return withCommit(await withSubscriptions(await withNotify(report, opts.notify), report, opts.subscriptions), opts.commit);
}

/** Resolves after `ms`, when `signal` aborts, or when `also` settles, whichever is first. */
function pause(ms: number, signal: AbortSignal | undefined, also?: Promise<unknown>): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    also?.then(done, done);
  });
}

/** One tick, then every run it launched is waited for and reaped. */
export async function runOnce(
  engine: TickEngine,
  opts: Pick<LoopOptions, "onReport" | "notify" | "subscriptions" | "commit">,
): Promise<void> {
  opts.onReport(await settle(await engine.tick(), opts));
  opts.onReport(await settle(await engine.drain(), opts));
}

interface DaemonHooks {
  onError: (err: unknown) => void;
  /** Awaited before every tick, never before the drain; a throw is reported and backed off as a tick's is. */
  beforeTick?: () => Promise<void>;
  /** Awaited after a tick's report when nothing is in flight and the loop is not stopping; a throw is reported. */
  whenIdle?: () => Promise<void>;
}

async function loop(engine: TickEngine, opts: LoopOptions, untilQuiet: boolean, daemon?: DaemonHooks): Promise<void> {
  const intervalMs = (opts.intervalSecs ?? DEFAULT_INTERVAL_SECS) * 1000;
  let backoffMs = intervalMs;
  while (!opts.signal?.aborted) {
    let report: TickReport;
    try {
      await daemon?.beforeTick?.();
      report = await engine.tick();
    } catch (err) {
      if (daemon === undefined) throw err;
      daemon.onError(err);
      backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
      await pause(backoffMs, opts.signal);
      continue;
    }
    backoffMs = intervalMs;
    opts.onReport(await settle(report, opts));
    if (daemon?.whenIdle !== undefined && engine.inFlight().length === 0 && !opts.signal?.aborted) {
      try {
        await daemon.whenIdle();
      } catch (err) {
        daemon.onError(err);
      }
    }
    if (untilQuiet && report.idle) return;
    if (opts.signal?.aborted) break;
    // A tick that changed the board with nothing left in flight is followed at once.
    if (!report.idle && engine.inFlight().length === 0) continue;
    await pause(intervalMs, opts.signal, engine.whenAnyRunEnds());
  }
  opts.onReport(await settle(await engine.drain(), opts));
}

/** Ticks until a tick reports idle: nothing in flight and nothing done. */
export function runUntilQuiet(engine: TickEngine, opts: LoopOptions): Promise<void> {
  return loop(engine, opts, true);
}

/**
 * Ticks until `signal` aborts, awaiting `beforeTick` before each tick and
 * `whenIdle` after each tick that leaves nothing in flight. A tick or
 * `beforeTick` that throws is reported, and the next waits up to a minute,
 * doubling; its board writes are carried by the next tick's commit.
 */
export function runDaemon(
  engine: TickEngine,
  opts: LoopOptions & DaemonHooks,
): Promise<void> {
  return loop(engine, opts, false, opts);
}
