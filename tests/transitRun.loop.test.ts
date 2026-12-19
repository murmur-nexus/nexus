// The daemon loop's order of calls: beforeTick before every tick, a retried
// one included, and never before the drain.
import { test } from "node:test";
import assert from "node:assert/strict";

import { runDaemon, runOnce, runUntilQuiet, type TickEngine, type TickReport } from "../src/transit/run/index.js";

const IDLE: TickReport = { entries: [], idle: true };

/** A fake engine logging every call; `tick` throws on the calls listed in `throwOn` (1-based). */
function fakeEngine(
  log: string[],
  opts: { throwOn?: number[]; onSuccess?: (n: number) => void; inFlight?: () => unknown[]; idle?: boolean } = {},
): TickEngine {
  let ticks = 0;
  let successes = 0;
  return {
    daemonId: "dmn_test",
    async tick() {
      ticks++;
      log.push("tick");
      if (opts.throwOn?.includes(ticks)) throw new Error(`tick ${ticks} failed`);
      successes++;
      opts.onSuccess?.(successes);
      return { entries: [], idle: opts.idle ?? false };
    },
    inFlight: (opts.inFlight ?? (() => [])) as TickEngine["inFlight"],
    whenAnyRunEnds: () => new Promise<void>(() => undefined),
    async drain() {
      log.push("drain");
      return IDLE;
    },
    stopDispatching: () => undefined,
    holdDispatching: () => undefined,
    usePreset: () => undefined,
  };
}

/** True when `log`, without its last entry, is `beforeTick`, `tick` pairs. */
function alternates(log: string[]): boolean {
  const body = log.slice(0, -1);
  return body.length % 2 === 0 && body.every((entry, i) => entry === (i % 2 === 0 ? "beforeTick" : "tick"));
}

test("S7: beforeTick runs before every tick, the one after a throwing tick included, and not before the drain", async () => {
  const log: string[] = [];
  const errors: unknown[] = [];
  const stop = new AbortController();
  const engine = fakeEngine(log, { throwOn: [2], onSuccess: (n) => n === 3 && stop.abort() });
  await runDaemon(engine, {
    onReport: () => undefined,
    intervalSecs: 0.005,
    signal: stop.signal,
    onError: (err) => {
      errors.push(err);
      log.push("onError");
    },
    beforeTick: async () => void log.push("beforeTick"),
  });
  assert.deepEqual(log, ["beforeTick", "tick", "beforeTick", "tick", "onError", "beforeTick", "tick", "beforeTick", "tick", "drain"]);
  assert.ok(alternates(log.filter((e) => e !== "onError")));
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as Error).message, "tick 2 failed");
  assert.equal(log[log.length - 1], "drain");
  assert.notEqual(log[log.length - 2], "beforeTick");
});

test("S7: a beforeTick that throws goes to onError and the loop goes on", async () => {
  const log: string[] = [];
  const errors: unknown[] = [];
  const stop = new AbortController();
  const engine = fakeEngine(log, { onSuccess: (n) => n === 2 && stop.abort() });
  let calls = 0;
  await runDaemon(engine, {
    onReport: () => undefined,
    intervalSecs: 0.005,
    signal: stop.signal,
    onError: (err) => {
      errors.push(err);
      log.push("onError");
    },
    beforeTick: async () => {
      calls++;
      log.push("beforeTick");
      if (calls === 1) throw new Error("the check failed");
    },
  });
  assert.deepEqual(log, ["beforeTick", "onError", "beforeTick", "tick", "beforeTick", "tick", "drain"]);
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as Error).message, "the check failed");
});

test("S4: each tick and the drain run tick, notify, commit, then the report, in that order", async () => {
  const log: string[] = [];
  const engine = fakeEngine(log);
  await runOnce(engine, {
    notify: async () => (log.push("notify"), []),
    commit: async () => (log.push("commit"), []),
    onReport: () => void log.push("report"),
  });
  assert.deepEqual(log, ["tick", "notify", "commit", "report", "drain", "notify", "commit", "report"]);

  log.length = 0;
  await runUntilQuiet(fakeEngine(log, { idle: true }), {
    notify: async () => (log.push("notify"), []),
    commit: async () => (log.push("commit"), []),
    onReport: () => void log.push("report"),
  });
  assert.deepEqual(log, ["tick", "notify", "commit", "report"]);
});

test("S4: a commit that rejects adds one warning entry at stage commit, and the loop goes on", async () => {
  const reports: TickReport[] = [];
  let calls = 0;
  await runOnce(fakeEngine([]), {
    commit: async () => {
      calls++;
      if (calls === 1) throw new Error("disk full");
      return [];
    },
    onReport: (r) => void reports.push(r),
  });
  assert.equal(calls, 2);
  assert.deepEqual(reports[0].entries, [
    { kind: "warning", stage: "commit", message: "the board commit failed: disk full; the next commit carries these changes" },
  ]);
  assert.deepEqual(reports[1].entries, []);
});

// bc2a0b15: the subscription pass runs after notify and before commit, given the tick's own report.

const TICK_ENTRY = { kind: "warning", stage: "Build", message: "from the tick" } as const;
const NOTIFY_ENTRY = { kind: "warning", stage: "notify", message: "from notify" } as const;
const SUB_ENTRY = { kind: "subscriber", name: "ops", door: "http://127.0.0.1:1", state: "failing", detail: "d" } as const;

function engineReporting(log: string[]): TickEngine {
  const engine = fakeEngine(log, { idle: true });
  return {
    ...engine,
    async tick() {
      log.push("tick");
      return { entries: [TICK_ENTRY], idle: true };
    },
  };
}

test("bc2a0b15: subscriptions run after notify and before commit, given the report without notify's entries", async () => {
  for (const drive of ["tick", "run", "daemon"] as const) {
    const log: string[] = [];
    const given: TickReport[] = [];
    const reports: TickReport[] = [];
    const stop = new AbortController();
    const opts = {
      notify: async () => (log.push("notify"), [NOTIFY_ENTRY]),
      subscriptions: async (r: TickReport) => (log.push("subscriptions"), given.push(r), [SUB_ENTRY]),
      commit: async () => (log.push("commit"), []),
      onReport: (r: TickReport) => {
        log.push("report");
        reports.push(r);
        stop.abort();
      },
    };
    const engine = engineReporting(log);
    if (drive === "tick") await runOnce(engine, opts);
    else if (drive === "run") await runUntilQuiet(engine, opts);
    else await runDaemon(engine, { ...opts, intervalSecs: 0.005, signal: stop.signal, onError: () => undefined });
    assert.deepEqual(log.slice(0, 5), ["tick", "notify", "subscriptions", "commit", "report"], drive);
    assert.deepEqual(given[0], { entries: [TICK_ENTRY], idle: true }, drive);
    assert.deepEqual(reports[0].entries, [TICK_ENTRY, NOTIFY_ENTRY, SUB_ENTRY], drive);
  }
});

test("bc2a0b15: a subscription pass that rejects adds one warning at stage subscribers, and commit still runs", async () => {
  const log: string[] = [];
  const reports: TickReport[] = [];
  await runOnce(fakeEngine(log), {
    subscriptions: async () => {
      throw new Error("lease file busy");
    },
    commit: async () => (log.push("commit"), []),
    onReport: (r) => void reports.push(r),
  });
  assert.deepEqual(log, ["tick", "commit", "drain", "commit"]);
  assert.deepEqual(reports[0].entries, [{ kind: "warning", stage: "subscribers", message: "the subscription pass failed: lease file busy" }]);
  assert.equal(reports.length, 2);
});

test("bc2a0b15: without subscriptions, reports are as before", async () => {
  const reports: TickReport[] = [];
  await runOnce(engineReporting([]), { notify: async () => [NOTIFY_ENTRY], onReport: (r) => void reports.push(r) });
  assert.deepEqual(reports[0], { entries: [TICK_ENTRY, NOTIFY_ENTRY], idle: true });
  assert.deepEqual(reports[1], { entries: [NOTIFY_ENTRY], idle: true });
});

test("S7: whenIdle runs after a tick's report only while nothing is in flight, and never after the drain", async () => {
  const log: string[] = [];
  const stop = new AbortController();
  let busy = true;
  const engine = fakeEngine(log, {
    inFlight: () => (busy ? ["run"] : []),
    onSuccess: (n) => {
      if (n === 2) busy = false;
      if (n === 3) stop.abort();
    },
  });
  // A tick that changed the board with something in flight waits for a run to end; let it time out quickly.
  await runDaemon(engine, {
    onReport: () => void log.push("report"),
    intervalSecs: 0.005,
    signal: stop.signal,
    onError: () => void log.push("onError"),
    whenIdle: async () => void log.push("whenIdle"),
  });
  assert.deepEqual(log, ["tick", "report", "tick", "report", "whenIdle", "tick", "report", "drain", "report"]);
});
