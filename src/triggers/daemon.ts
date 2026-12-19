// The transit daemon as a runner of its project's triggers: it runs the project-scoped
// triggers in `<project>/.nexus/<words>/` while no window is open, on its own timers
// beside the tick loop. It never runs a session trigger and never wakes a capsule: a
// wake it fires waits in the file for a window. What it causes is one stdout line each,
// at most once per daemon run, and a fire that records a domain event one more: what
// recording it came to. That event is recorded through a board handle of its own, beside
// the one the tick loop holds.

import os from "node:os";

import { killRunningChecks } from "./check.js";
import { labelLine } from "./render.js";
import { triggerDepsWith, TriggerSet, type TriggerDeps } from "./runner.js";
import { ApprovalKey, approvalKeyPath } from "./seal.js";
import { TriggerStore, type TriggerLeaseTiming } from "./store.js";
import * as words from "./words.js";

interface DaemonTriggersOptions {
  projectDir: string;
  /** The daemon's id, `daemonIdFor(projectDir)`. */
  daemonId: string;
  pid?: number;
  host?: string;
  /** One line to stdout; one warning line to stderr. */
  out: (text: string) => void;
  err: (text: string) => void;
  deps?: Partial<TriggerDeps>;
  lease?: Partial<TriggerLeaseTiming>;
  env?: NodeJS.ProcessEnv;
}

export interface DaemonTriggers {
  /** Releases every lease it holds (`released`, the daemon stopped) and kills running checks. */
  stop(): void;
}

/** Starts the daemon's trigger runner; null when the folder or the key is refused (said once on stderr). */
export function startDaemonTriggers(options: DaemonTriggersOptions): DaemonTriggers | null {
  const deps = triggerDepsWith(options.deps);
  const key = new ApprovalKey(approvalKeyPath(options.env ?? process.env), options.projectDir);
  const opened = TriggerStore.open(options.projectDir, { key });
  const refused = "refused" in opened ? opened.refused : key.refusal();
  if (refused !== null) {
    if (!("refused" in opened)) opened.close();
    options.err(words.daemonRefused(refused));
    return null;
  }
  const store = opened as TriggerStore;
  if (store.exists()) options.out(words.daemonWatching(store.dir));
  const set = new TriggerSet(deps, {
    store,
    runner: { id: options.daemonId, kind: "daemon", pid: options.pid ?? process.pid, host: options.host ?? os.hostname() },
    conversation: null,
    showsPerson: false,
    lease: options.lease,
    stopDetail: words.RELEASED_DAEMON_STOPPED,
  });
  const said = new Set<string>();
  const once = (key: string, text: string) => {
    if (said.has(key)) return;
    said.add(key);
    options.out(text);
  };
  set.onEvent((event) => {
    const { record } = event;
    const label = labelLine(record.label);
    if (event.kind === "fired") {
      const fired = [...record.history].reverse().find((h) => h.event === "fired");
      once(`${record.id}:fired:${record.fires}`, words.daemonFired(record.id, label, fired?.detail ?? null));
      const outcome = event.eventOutcome;
      if (outcome) {
        const text = outcome.ok ? words.daemonRecorded(record.id, label, outcome.lines[0]) : words.daemonNotRecorded(record.id, label, labelLine(outcome.message));
        once(`${record.id}:event:${record.fires}`, text);
      }
    } else if (event.kind === "expired") {
      once(`${record.id}:expired`, words.daemonExpired(record.id, label));
    }
  });
  set.onFolder((event) => {
    if (event.kind === "needs-approval" && event.changed) once(`${event.record.id}:changed`, words.daemonChanged(event.record.id, labelLine(event.record.label)));
  });
  set.start();
  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      set.stop();
      killRunningChecks();
    },
  };
}
