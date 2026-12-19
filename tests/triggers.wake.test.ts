// S2, S3, S5, S13, S16: the wake delivery queue against a fake WakeTarget. Each fire of
// a waking trigger is delivered by the first match of: gone, safety check (held), a
// question (answered), busy (held), idle (a new task). One at a time, first in first
// out, one held wake per trigger.
process.env.TZ = "Europe/Amsterdam";

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { TriggerSet } from "../src/triggers/runner.js";
import { TriggerConsole } from "../src/triggers/console.js";
import { WakeQueue, wakeOf } from "../src/triggers/wake.js";
import { triggerStripLines } from "../src/triggers/render.js";
import { FakeClock, fakeDeps, fakeWakeTarget, recordingSurface, recordingWakeSurface, scriptedRunner, settle, stripAnsi } from "./support/triggers.js";
import type { WakeTargetState } from "../src/triggers/wake.js";

const local = (h: number, m: number, s = 0) => new Date(2026, 10, 22, h, m, s).getTime();

function setup(state: WakeTargetState = { kind: "idle" }, script: Parameters<typeof scriptedRunner>[1] = () => ({ exit: 1 })) {
  const clock = new FakeClock(local(14, 0));
  const runner = scriptedRunner(clock, script);
  const set = new TriggerSet(fakeDeps(clock, runner.runCheck));
  const surface = recordingSurface();
  const console = new TriggerConsole(set, surface.surface, { cwd: "/work", now: clock.now });
  const target = fakeWakeTarget(state);
  const wakeSurface = recordingWakeSurface();
  const queue = new WakeQueue(set, target.target, wakeSurface.surface, { now: clock.now });
  const stop = () => {
    queue.stop();
    console.stop();
  };
  return { clock, set, console, target, queue, wake: wakeSurface.calls, triggerCalls: surface.calls, runner, stop };
}

const events = (set: TriggerSet, id: string) => set.get(id)!.history.map((h) => h.event);

describe("the message", () => {
  test("prefix, prompt, blank line, then what fired, when it ran and when it was due", async () => {
    const { clock, set, console, target, stop } = setup();
    console.run({ text: `add --every 1m --label "deploy ]x\nnow" --wake 'check the deploy'` }, "person");
    await clock.advance(60_000);
    const text = target.started[0].text;
    const lines = text.split("\n");
    assert.equal(lines[0], "[trigger: deploy )x now] check the deploy", "] becomes ) and line breaks become spaces in the brackets");
    assert.equal(lines[1], "");
    assert.equal(lines[2], "t1 fired at 14:01:00 (due 14:01:00): fire 1, every 1m");
    assert.equal(target.started[0].note, "fire 1 · due 14:01:00 · ran 14:01:00");
    assert.ok(text.startsWith("["), "a wake message always starts with [");
    stop();
    void set;
  });

  test("a command source names the check and its last output; an --at names its time", async () => {
    const { clock, set, console, target, stop } = setup({ kind: "idle" }, (n) => (n === 2 ? { exit: 0, output: "deployed v2" } : { exit: 1 }));
    console.run({ text: `add --every 5s --wake "say done" -- ./check.sh` }, "person");
    await clock.advance(10_000);
    assert.equal(target.started.length, 1);
    assert.match(target.started[0].text, /^\[trigger: \.\/check\.sh\] say done\n\nt1 fired at 14:00:05 \(due 14:00:05\): check 2 of `\.\/check\.sh` exited 0\. Last output: deployed v2$/);
    target.set({ kind: "idle" });
    console.run({ text: `add --at 14:30 --wake standup` }, "person");
    await clock.advance(30 * 60_000);
    assert.match(target.started.at(-1)!.text, /: due at 14:30$/);
    stop();
    void set;
  });
});

describe("S1 (unit): an idle capsule", () => {
  test("one task per fire; history has fired with both times, then woke naming the task", async () => {
    const { clock, set, console, target, stop } = setup();
    console.run({ text: `add --every 1m --label deploy --wake 'check the deploy'` }, "person");
    await clock.advance(60_000);
    assert.equal(target.started.length, 1);
    const t1 = set.get("t1")!;
    const fired = t1.history.find((h) => h.event === "fired")!;
    assert.equal(fired.dueAt, local(14, 1));
    assert.equal(fired.ranAt, local(14, 1));
    const woke = t1.history.find((h) => h.event === "woke")!;
    assert.equal(woke.detail, "started task tsk_1");
    stop();
  });
});

describe("S2 (unit): an ended capsule", () => {
  test("a gone target gets no task and no answer; the person is told and the trigger ends cancelled", async () => {
    const { clock, set, console, target, wake, stop } = setup({ kind: "gone", reason: "Capsule process exited (exit code 0)" });
    console.run({ text: `add --every 1m --label deploy --wake 'check the deploy'` }, "person");
    console.run({ text: `add --every 5s --label plain -- false` }, "person");
    await clock.advance(60_000);
    assert.equal(target.started.length, 0);
    assert.equal(target.answered.length, 0);
    const ended = wake.filter((c) => c.kind === "ended");
    assert.equal(ended.length, 1);
    assert.ok(ended[0].title!.includes("nothing was sent: the capsule has ended (Capsule process exited (exit code 0))"), ended[0].title);
    assert.match(ended[0].detail!, /press ↑/);
    assert.ok(ended[0].text!.startsWith("[trigger: deploy] check the deploy\n\nt1 fired at"));
    const t1 = set.get("t1")!;
    assert.ok(events(set, "t1").includes("wake-undelivered"));
    assert.equal(t1.state, "cancelled");
    assert.equal(t1.history.at(-1)!.detail, "the capsule ended");
    assert.equal(set.get("t2")!.state, "waiting", "a trigger that only tells the person keeps running");
    stop();
  });

  test("a held wake is not sent once the capsule ends", async () => {
    const { clock, set, console, target, queue, wake, stop } = setup({ kind: "busy" });
    console.run({ text: `add --every 1m --label deploy --wake go` }, "person");
    await clock.advance(60_000);
    assert.equal(queue.pending().length, 1);
    target.set({ kind: "gone", reason: "it shut down" });
    queue.poke();
    assert.equal(target.started.length, 0);
    assert.equal(queue.pending().length, 0);
    assert.equal(wake.filter((c) => c.kind === "ended").length, 1);
    assert.equal(set.get("t1")!.state, "cancelled");
    stop();
  });

  test("a hand-over that finds the capsule gone is the ended case", async () => {
    const { clock, set, console, target, wake, stop } = setup();
    target.outcome(async () => {
      target.set({ kind: "gone", reason: "it exited" });
      return { kind: "gone", reason: "it exited" };
    });
    console.run({ text: `add --every 1m --wake go` }, "person");
    await clock.advance(60_000);
    assert.equal(wake.filter((c) => c.kind === "ended").length, 1);
    assert.deepEqual(events(set, "t1").slice(-3), ["fired", "wake-undelivered", "cancelled"]);
    stop();
  });
});

describe("S3 (unit): a wake during a response waits", () => {
  test("held with one line while busy; delivered once the target is idle and poked", async () => {
    const { clock, set, console, target, queue, wake, stop } = setup({ kind: "busy" });
    console.run({ text: `add --every 1m --label deploy --wake 'check the deploy'` }, "person");
    await clock.advance(60_000);
    assert.equal(target.started.length, 0);
    assert.deepEqual(wake.filter((c) => c.kind === "system").map((c) => c.text), ["t1 deploy: wake held until the capsule's response ends"]);
    assert.ok(stripAnsi(triggerStripLines(set.live(), clock.now(), 200)[0]).endsWith("· wake held"));
    queue.poke();
    assert.equal(target.started.length, 0, "still busy");
    assert.equal(wake.filter((c) => c.kind === "system").length, 1, "the held line is said once");
    target.set({ kind: "idle" });
    queue.poke();
    await settle();
    assert.equal(target.started.length, 1);
    assert.deepEqual(events(set, "t1").slice(-3), ["fired", "wake-held", "woke"]);
    assert.ok(!stripAnsi(triggerStripLines(set.live(), clock.now(), 200)[0]).includes("wake held"));
    stop();
  });
});

describe("a cancelled trigger's held wake", () => {
  test("is not delivered: cancel while busy, then idle and poke, sends nothing and records wake-undelivered", async () => {
    const { clock, set, console, target, queue, stop } = setup({ kind: "busy" });
    console.run({ text: `add --every 1m --label deploy --wake 'check the deploy'` }, "person");
    await clock.advance(60_000);
    assert.equal(queue.pending().length, 1, "held while busy");
    const cancelled = set.cancel("t1");
    assert.ok("state" in cancelled && cancelled.state === "cancelled");
    assert.equal(queue.pending().length, 0);
    target.set({ kind: "idle" });
    queue.poke();
    await settle();
    assert.equal(target.started.length, 0, "no wake after the cancel");
    assert.equal(target.answered.length, 0);
    const t1 = set.get("t1")!;
    const last = t1.history.at(-1)!;
    assert.equal(last.event, "wake-undelivered");
    assert.equal(last.detail, "the trigger was cancelled");
    assert.ok(last.dueAt !== undefined && last.ranAt !== undefined);
    assert.deepEqual(events(set, "t1").slice(-4), ["fired", "wake-held", "cancelled", "wake-undelivered"]);
    stop();
  });

  test("a held wake of a trigger that reached its deadline is still delivered: it fired inside its lifetime", async () => {
    const { clock, set, console, target, queue, stop } = setup({ kind: "busy" });
    console.run({ text: `add --every 1m --for 1m --label deploy --wake 'check the deploy'` }, "person");
    await clock.advance(2 * 60_000);
    assert.equal(set.get("t1")!.state, "expired");
    target.set({ kind: "idle" });
    queue.poke();
    await settle();
    assert.equal(target.started.length, 1);
    assert.equal(events(set, "t1").at(-1), "woke");
    stop();
  });

  test("cancelling one trigger leaves another's held wake in line", async () => {
    const { clock, set, console, target, queue, stop } = setup({ kind: "busy" });
    console.run({ text: `add --every 1m --label a --wake one` }, "person");
    console.run({ text: `add --every 1m --label b --wake two` }, "person");
    await clock.advance(60_000);
    set.cancel("t1");
    target.set({ kind: "idle" });
    queue.poke();
    await settle();
    assert.deepEqual(target.started.map((w) => w.id), ["t2"]);
    stop();
  });
});

describe("S5: a safety check is never answered by a wake", () => {
  test("held with its own line; started as a task once the target is idle", async () => {
    const { clock, console, target, queue, wake, stop } = setup({ kind: "input-required", taskId: "tsk_q", safetyCheck: true });
    console.run({ text: `add --every 1m --label deploy --wake go` }, "person");
    await clock.advance(60_000);
    assert.equal(target.answered.length, 0);
    assert.equal(target.started.length, 0);
    assert.ok(wake.some((c) => c.kind === "system" && c.text!.includes("the capsule is asking you a safety check")));
    target.set({ kind: "idle" });
    queue.poke();
    await settle();
    assert.equal(target.started.length, 1);
    assert.equal(target.answered.length, 0);
    stop();
  });

  test("an ordinary question is answered with the whole message", async () => {
    const { clock, set, console, target, stop } = setup({ kind: "input-required", taskId: "tsk_q", safetyCheck: false });
    console.run({ text: `add --every 1m --label deploy --wake go` }, "person");
    await clock.advance(60_000);
    assert.equal(target.started.length, 0);
    assert.equal(target.answered.length, 1);
    assert.equal(target.answered[0].taskId, "tsk_q");
    assert.ok(target.answered[0].wake.text.startsWith("[trigger: deploy] go\n\n"));
    assert.equal(set.get("t1")!.history.at(-1)!.detail, "answered task tsk_q");
    stop();
  });
});

describe("S13: coalescing and order", () => {
  test("t1 fires three times and t2 once while busy: t1 holds one wake, then t1, then t2, one per idle poke", async () => {
    const { clock, set, console, target, queue, stop } = setup({ kind: "busy" });
    console.run({ text: `add --every 1m --label one --wake a` }, "person");
    await clock.advance(30_000);
    console.run({ text: `add --every 2m --label two --wake b` }, "person");
    await clock.advance(150_000); // t1 fires at 1m, 2m, 3m; t2 at 2m30s
    assert.equal(set.get("t1")!.fires, 3);
    assert.equal(set.get("t2")!.fires, 1);
    const pending = queue.pending();
    assert.deepEqual(pending.map((w) => w.id), ["t1", "t2"]);
    assert.equal(pending[0].fire, 3, "the latest fire's message");
    assert.equal(pending[0].dueAt, local(14, 3));
    assert.equal(events(set, "t1").filter((e) => e === "wake-coalesced").length, 2);
    assert.equal(events(set, "t1").filter((e) => e === "wake-held").length, 1);

    target.set({ kind: "idle" });
    queue.poke();
    await settle();
    assert.deepEqual(target.started.map((w) => w.id), ["t1"]);
    assert.match(target.started[0].text, /fire 3, every 1m$/);
    target.set({ kind: "idle" });
    queue.poke();
    await settle();
    assert.deepEqual(target.started.map((w) => w.id), ["t1", "t2"]);
    assert.equal(target.started.length, 2);
    stop();
  });
});

describe("S16: a refused wake", () => {
  test("recorded undelivered with the refusal and warned; the trigger stays waiting; the next fire wakes", async () => {
    const { clock, set, console, target, wake, stop } = setup();
    target.outcome(async () => ({ kind: "refused", reason: "the capsule's queue is full (queue full)" }));
    console.run({ text: `add --every 1m --label deploy --wake go` }, "person");
    await clock.advance(60_000);
    const t1 = set.get("t1")!;
    const undelivered = t1.history.find((h) => h.event === "wake-undelivered")!;
    assert.match(undelivered.detail!, /queue full/);
    const warning = wake.find((c) => c.kind === "warning")!;
    assert.match(warning.title!, /t1 deploy fired, and the capsule would not take its message/);
    assert.match(warning.detail!, /keeps running/);
    assert.equal(t1.state, "waiting");
    target.set({ kind: "idle" });
    await clock.advance(60_000);
    assert.equal(set.get("t1")!.history.at(-1)!.event, "woke");
    stop();
  });

  test("a hand-over that throws counts as failed and is recorded", async () => {
    const { clock, set, console, target, stop } = setup();
    target.outcome(() => Promise.reject(new Error("socket hang up")));
    console.run({ text: `add --every 1m --wake go` }, "person");
    await clock.advance(60_000);
    assert.match(set.get("t1")!.history.at(-1)!.detail!, /socket hang up/);
    stop();
  });
});

describe("a trigger that only tells the person", () => {
  test("is never handed to the target, and keeps its fire block", async () => {
    const { clock, console, target, triggerCalls, stop } = setup();
    console.run({ text: `add --every 1m --label tick` }, "person");
    await clock.advance(60_000);
    assert.equal(target.started.length, 0);
    assert.equal(triggerCalls.filter((c) => c.kind === "lines").length, 1);
    stop();
  });

  test("wakeOf gives nothing for it", () => {
    const { set, console, stop } = setup();
    console.run({ text: `add --every 1m` }, "person");
    assert.equal(wakeOf(set.get("t1")!), null);
    stop();
  });

  test("a waking trigger's fire commits no fire block: its wake is the visible event", async () => {
    const { clock, console, triggerCalls, stop } = setup();
    console.run({ text: `add --every 1m --wake go` }, "person");
    await clock.advance(60_000);
    assert.equal(triggerCalls.filter((c) => c.kind === "lines").length, 0);
    stop();
  });
});

describe("stopping", () => {
  test("a stopped queue sends nothing and leaves no timer", async () => {
    const { clock, console, target, queue, stop } = setup({ kind: "busy" });
    console.run({ text: `add --every 1m --wake go` }, "person");
    await clock.advance(60_000);
    stop();
    target.set({ kind: "idle" });
    queue.poke();
    await clock.advance(10 * 60_000);
    assert.equal(target.started.length, 0);
    assert.equal(clock.pending(), 0);
  });
});
