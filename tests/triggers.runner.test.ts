// The runner on a fake clock: chained checks that never overlap, the deadline that
// stops a running check and discards it, cancel, approval, and the live limits.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { TriggerSet, type TriggerEvent } from "../src/triggers/runner.js";
import { triggerExpiredBlock } from "../src/triggers/render.js";
import type { TriggerRecord } from "../src/triggers/record.js";
import { FakeClock, fakeDeps, scriptedRunner, stripAnsi } from "./support/triggers.js";

const spec = (over: Partial<{ label: string; command: string; everyMs: number; forMs: number }> = {}) => ({
  label: "wait",
  command: "false",
  cwd: "/tmp",
  everyMs: 5_000,
  forMs: 60_000,
  ...over,
});

function setup(script: Parameters<typeof scriptedRunner>[1]) {
  const clock = new FakeClock();
  const runner = scriptedRunner(clock, script);
  const set = new TriggerSet(fakeDeps(clock, runner.runCheck));
  const events: TriggerEvent[] = [];
  set.onEvent((e) => events.push(e));
  return { clock, runner, set, events };
}

const record = (r: TriggerRecord | { refused: string }): TriggerRecord => {
  assert.ok(!("refused" in r), JSON.stringify(r));
  return r as TriggerRecord;
};

describe("S2 control: a command that never succeeds", () => {
  test("every 5s for 60s: no fire, one expired at 60s, 12 checks, and the timeout block says so", async () => {
    const { clock, runner, set, events } = setup(() => ({ exit: 1, output: "not yet" }));
    const start = clock.now();
    record(set.add(spec(), "person"));
    await clock.advance(61_000);
    assert.equal(events.filter((e) => e.kind === "fired").length, 0);
    const expired = events.filter((e) => e.kind === "expired");
    assert.equal(expired.length, 1);
    assert.equal(expired[0].record.endedAt! - start, 60_000);
    assert.equal(expired[0].record.checks, 12);
    assert.equal(runner.calls.length, 12);
    assert.deepEqual(runner.calls.map((c) => c.startedAt - start), [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map((s) => s * 1000));
    const text = stripAnsi(triggerExpiredBlock(expired[0].record, 120).join("\n"));
    assert.match(text, /ended at its deadline without firing/);
    assert.match(text, /12 checks/);
    assert.match(text, /last exit 1/);
    assert.equal(clock.pending(), 0, "no timer is left behind");
  });
});

describe("S5: slow checks never overlap", () => {
  test("13s checks every 5s for 60s start at 0, 13, 26, 39, 52; the one at 52 is discarded at 60", async () => {
    const { clock, runner, set, events } = setup(() => ({ exit: 1, takesMs: 13_000 }));
    const start = clock.now();
    record(set.add(spec(), "person"));
    await clock.advance(61_000);
    assert.equal(runner.maxRunning, 1);
    assert.deepEqual(runner.calls.map((c) => (c.startedAt - start) / 1000), [0, 13, 26, 39, 52]);
    assert.equal(runner.calls[4].signal.aborted, true, "the check running at the deadline was aborted");
    const t1 = set.get("t1")!;
    assert.equal(t1.checks, 4);
    assert.equal(t1.state, "expired");
    assert.equal(events.filter((e) => e.kind === "expired").length, 1);
    assert.equal(clock.pending(), 0);
  });

  test("the time limit a check is given is max(5 × every, 60s)", async () => {
    const { runner, set } = setup(() => ({ exit: 1 }));
    set.add(spec({ everyMs: 5_000 }), "person");
    set.add(spec({ everyMs: 30_000 }), "person");
    assert.deepEqual(runner.calls.map((c) => c.limitMs), [60_000, 150_000]);
  });
});

describe("S6: cancel during the second check", () => {
  test("ends cancelled, aborts the check, and nothing runs after; a second cancel is refused", async () => {
    const { clock, runner, set, events } = setup((n) => (n === 1 ? { exit: 1 } : { exit: 1, takesMs: Infinity }));
    record(set.add(spec(), "person"));
    await clock.advance(5_000);
    assert.equal(runner.calls.length, 2);
    const cancelled = record(set.cancel("t1"));
    assert.equal(cancelled.state, "cancelled");
    assert.equal(runner.calls[1].signal.aborted, true);
    assert.deepEqual(set.live(), []);
    await clock.advance(60_000);
    assert.equal(runner.calls.length, 2);
    assert.equal(set.get("t1")!.checks, 1, "the aborted check is not counted");
    assert.deepEqual(set.cancel("t1"), { refused: "t1 is already cancelled" });
    assert.equal(events.filter((e) => e.kind === "cancelled").length, 1);
    assert.equal(clock.pending(), 0);
  });
});

describe("firing", () => {
  test("the first exit 0 fires once, and the trigger runs nothing after", async () => {
    const { clock, runner, set, events } = setup((n) => ({ exit: n === 3 ? 0 : 1, output: `check ${n}` }));
    record(set.add(spec(), "person"));
    await clock.advance(30_000);
    const fired = events.filter((e) => e.kind === "fired");
    assert.equal(fired.length, 1);
    assert.equal(fired[0].record.checks, 3);
    assert.equal(fired[0].record.lastExit, 0);
    assert.equal(fired[0].record.lastOutput, "check 3");
    assert.equal(runner.calls.length, 3);
    assert.equal(clock.pending(), 0);
  });

  test("a changed exit is its own event, carrying the previous exit", async () => {
    const exits = [1, 1, 127, 127, 0];
    const { clock, set, events } = setup((n) => ({ exit: exits[n - 1] }));
    set.add(spec(), "person");
    await clock.advance(30_000);
    assert.deepEqual(events.map((e) => e.kind), ["added", "check", "check", "changed", "check", "fired"]);
    assert.equal(events[3].previousExit, 1);
  });
});

describe("approval", () => {
  test("a capsule's trigger runs nothing until approved; approval starts it with a fresh deadline", async () => {
    const { clock, runner, set } = setup(() => ({ exit: 1 }));
    const t = record(set.add(spec({ forMs: 60_000 }), "capsule"));
    assert.equal(t.state, "awaiting-approval");
    await clock.advance(10_000);
    assert.equal(runner.calls.length, 0);
    const approved = record(set.approve("t1"));
    assert.equal(approved.state, "waiting");
    assert.equal(approved.lifetime.deadlineAt, clock.now() + 60_000);
    assert.equal(runner.calls.length, 1);
    assert.equal(record(set.cancel("t1")).state, "cancelled");
  });

  test("an unanswered request lapses after its lifetime, ending expired without a check", async () => {
    const { clock, runner, set, events } = setup(() => ({ exit: 1 }));
    set.add(spec({ forMs: 60_000 }), "capsule");
    await clock.advance(60_000);
    assert.equal(set.get("t1")!.state, "expired");
    assert.equal(runner.calls.length, 0);
    assert.deepEqual(events.map((e) => e.kind), ["requested", "expired"]);
  });

  test("refuse ends it without running; approve and refuse of a person's trigger are refused", () => {
    const { runner, set } = setup(() => ({ exit: 1, takesMs: Infinity }));
    set.add(spec(), "capsule");
    assert.equal(record(set.refuse("t1")).state, "refused");
    assert.equal(runner.calls.length, 0);
    set.add(spec(), "person");
    assert.match((set.approve("t2") as { refused: string }).refused, /not awaiting approval/);
    assert.match((set.approve("t1") as { refused: string }).refused, /already refused/);
    set.stop();
  });
});

describe("limits and stop", () => {
  test("16 live at most; 4 awaiting approval at most", () => {
    const { set } = setup(() => ({ exit: 1, takesMs: Infinity }));
    for (let i = 0; i < 4; i++) record(set.add(spec(), "capsule"));
    assert.match((set.add(spec(), "capsule") as { refused: string }).refused, /4 .* already await approval/);
    for (let i = 0; i < 12; i++) record(set.add(spec(), "person"));
    assert.match((set.add(spec(), "person") as { refused: string }).refused, /already holds 16 live/);
    set.stop();
  });

  test("stop ends every live trigger quietly and aborts its check", async () => {
    const { clock, runner, set, events } = setup(() => ({ exit: 1, takesMs: Infinity }));
    set.add(spec(), "person");
    set.add(spec(), "capsule");
    const before = events.length;
    set.stop();
    assert.equal(events.length, before, "no event on stop");
    assert.equal(runner.calls[0].signal.aborted, true);
    assert.deepEqual(set.list().map((r) => r.state), ["cancelled", "cancelled"]);
    assert.equal(clock.pending(), 0);
    assert.ok("refused" in set.add(spec(), "person"));
  });

  test("every event carries a copy: changing it changes nothing in the set", () => {
    const { set, events } = setup(() => ({ exit: 1, takesMs: Infinity }));
    set.add(spec(), "person");
    events[0].record.label = "changed";
    assert.equal(set.get("t1")!.label, "wait");
    const r = set.get("t1")!;
    assert.equal(r.v, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(r)), r, "the record is JSON-safe");
    set.stop();
  });
});
