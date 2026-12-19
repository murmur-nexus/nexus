// S13: a wake fired where no capsule can take it waits in the file. The window running
// the conversation that asked delivers it; any other window saves it to the prompt
// history and says so; two windows racing for one wake, only one takes it.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { WakeQueue } from "../src/triggers/wake.js";
import { FakeClock, fakeWakeTarget, folderSet, readTrigger, recordingWakeSurface, tempFolder, testRunner } from "./support/triggers.js";

/** t1: a project `--every 1m --wake "check"` added by ctx_A's window, fired twice by a daemon. */
async function firedTwiceByDaemon() {
  const dir = tempFolder();
  const clock = new FakeClock();
  const w0 = folderSet(dir, { clock, conversation: "ctx_A", showsPerson: true });
  const added = w0.set.add({ label: "every 1m", clock: { kind: "every", everyMs: 60_000 }, forMs: 3_600_000, wake: "check" }, "person");
  assert.ok(!("refused" in added));
  assert.equal(added.action.kind === "wake" && added.action.conversation, "ctx_A");
  w0.set.stop();

  const daemon = folderSet(dir, { clock, runner: testRunner("daemon") });
  daemon.set.start();
  await clock.advance(2 * 60_000 + 1_000);
  daemon.set.stop();
  return { dir, clock };
}

function windowWithQueue(dir: string, clock: FakeClock, conversation: string) {
  const made = folderSet(dir, { clock, conversation, showsPerson: true });
  const target = fakeWakeTarget();
  const surface = recordingWakeSurface();
  const queue = new WakeQueue(made.set, target.target, surface.surface, { now: clock.now });
  return { ...made, target, surface, queue };
}

describe("S13: a daemon's wake waits for the capsule that asked", () => {
  test("fired twice with no capsule: the second message waits, one wake-coalesced, nothing sent", async () => {
    const { dir } = await firedTwiceByDaemon();
    const t1 = readTrigger(dir, "t1").record;
    assert.equal(t1.fires, 2);
    assert.equal(t1.pendingWake?.fire, 2);
    assert.ok(t1.pendingWake?.text.startsWith("[trigger: every 1m] check"), t1.pendingWake?.text);
    assert.equal(t1.history.filter((h) => h.event === "wake-coalesced").length, 1);
    assert.equal(t1.history.filter((h) => h.event === "woke").length, 0);
  });

  test("ctx_A's window opens: one startTask with the message, the wake cleared, woke recorded", async () => {
    const { dir, clock } = await firedTwiceByDaemon();
    const pending = readTrigger(dir, "t1").record.pendingWake!;
    const a = windowWithQueue(dir, clock, "ctx_A");
    a.set.start();
    await clock.advance(0);
    assert.equal(a.target.started.length, 1);
    assert.equal(a.target.started[0].text, pending.text);
    const t1 = readTrigger(dir, "t1").record;
    assert.equal(t1.pendingWake, null);
    assert.equal(t1.history.filter((h) => h.event === "woke").length, 1);
    a.queue.stop();
    a.set.stop();
  });

  test("ctx_B's window opens: nothing sent; the message saved, the warning says why, wake-undelivered recorded", async () => {
    const { dir, clock } = await firedTwiceByDaemon();
    const pending = readTrigger(dir, "t1").record.pendingWake!;
    const b = windowWithQueue(dir, clock, "ctx_B");
    b.set.start();
    await clock.advance(0);
    assert.equal(b.target.started.length, 0);
    const saved = b.surface.calls.filter((c) => c.kind === "saved");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].text, pending.text);
    assert.ok(saved[0].title?.includes("the capsule that asked is not running in this window"), saved[0].title);
    assert.ok(saved[0].detail?.includes("press ↑"), saved[0].detail);
    const t1 = readTrigger(dir, "t1").record;
    assert.equal(t1.pendingWake, null);
    assert.equal(t1.history.filter((h) => h.event === "wake-undelivered").length, 1);
    b.queue.stop();
    b.set.stop();
  });

  test("two windows racing for one pending wake: exactly one takes it", async () => {
    const { dir, clock } = await firedTwiceByDaemon();
    const a = windowWithQueue(dir, clock, "ctx_A");
    const b = windowWithQueue(dir, clock, "ctx_A");
    a.set.scan();
    b.set.scan();
    await clock.advance(0);
    assert.equal(a.target.started.length + b.target.started.length, 1);
    assert.equal(readTrigger(dir, "t1").record.history.filter((h) => h.event === "woke").length, 1);
    for (const w of [a, b]) {
      w.queue.stop();
      w.set.stop();
    }
  });
});

describe("when the window's capsule ends", () => {
  test("its session wake triggers end cancelled; its project wake triggers are released, and a later fire waits in the file", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const w = windowWithQueue(dir, clock, "ctx_A");
    w.set.start();
    const every = { kind: "every" as const, everyMs: 60_000 };
    assert.ok(!("refused" in w.set.add({ label: "proj", clock: every, forMs: 3_600_000, wake: "p" }, "person")));
    assert.ok(!("refused" in w.set.add({ label: "sess", clock: every, forMs: 3_600_000, wake: "s", scope: "session" }, "person")));
    w.target.set({ kind: "gone", reason: "exited" });
    w.queue.poke();

    const t2 = readTrigger(dir, "t2").record;
    assert.equal(t2.state, "cancelled");
    assert.equal(t2.history[t2.history.length - 1].detail, "the capsule ended");
    let t1 = readTrigger(dir, "t1").record;
    assert.equal(t1.state, "waiting");
    assert.deepEqual([t1.history[t1.history.length - 1].event, t1.history[t1.history.length - 1].detail], ["released", "the capsule ended"]);

    await clock.advance(61_000);
    t1 = readTrigger(dir, "t1").record;
    assert.equal(t1.fires, 1);
    assert.equal(t1.pendingWake?.fire, 1, "the fire waits for a window running ctx_A");
    assert.equal(w.target.started.length, 0);
    w.queue.stop();
    w.set.stop();
  });
});
