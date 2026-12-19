// S2, S3, S4: closing a window keeps a project trigger, its deadline and its history; a
// clock due while nothing ran fires once, late; a missed `--at` fires once on return,
// and a command trigger whose deadline passed while nothing ran ends expired, saying so.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { triggerFiredBlock } from "../src/triggers/render.js";
import { FakeClock, folderSet, folderWindow, readTrigger, stripAnsi, surfaceText, tempFolder } from "./support/triggers.js";

const local = (h: number, m: number, s = 0) => new Date(2026, 10, 23, h, m, s).getTime();

describe("S2: a restart keeps a trigger, its deadline and its history", () => {
  test("A runs three checks and closes; B claims it and runs check 4 with the same deadline", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const a = folderWindow(dir, { clock, script: () => ({ exit: 1, output: "503" }) });
    assert.equal((await a.console.run({ text: "add --every 30s --for 30m --label deploy -- curl -sf x" }, "person")).exit, 0);
    await clock.advance(61_000);
    assert.equal(a.checks.calls.length, 3);
    const deadline = readTrigger(dir, "t1").record.lifetime.deadlineAt;
    a.stop();

    const after = readTrigger(dir, "t1").record;
    assert.equal(after.state, "waiting");
    assert.equal(after.checks, 3);
    assert.equal(after.lifetime.deadlineAt, deadline);
    const last = after.history[after.history.length - 1];
    assert.equal(last.event, "released");
    assert.equal(last.detail, "the window closed");
    const probe = folderSet(dir, { clock });
    assert.equal(probe.store.read().leases.get("t1")?.holder, null);
    probe.store.close();

    const b = folderWindow(dir, { clock, script: () => ({ exit: 1, output: "503" }) });
    const claimed = readTrigger(dir, "t1").record.history.filter((h) => h.event === "claimed");
    assert.equal(claimed.length, 2);
    assert.equal(claimed[1].by, b.runner.id);
    await clock.advance(30_000);
    assert.equal(b.checks.calls.length, 1, "B ran check 4");
    const now = readTrigger(dir, "t1").record;
    assert.equal(now.checks, 4);
    assert.equal(now.lifetime.deadlineAt, deadline);
    b.stop();
  });

  test("control: a session trigger ends cancelled when its window closes, and B never claims it", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const a = folderWindow(dir, { clock });
    assert.equal((await a.console.run({ text: "add --scope session --every 30s -- false" }, "person")).exit, 0);
    a.stop();
    const t1 = readTrigger(dir, "t1").record;
    assert.equal(t1.state, "cancelled");
    assert.equal(t1.history[t1.history.length - 1].detail, "the window closed");
    const b = folderWindow(dir, { clock });
    await clock.advance(5_000);
    assert.equal(b.checks.calls.length, 0);
    assert.equal(readTrigger(dir, "t1").record.history.filter((h) => h.event === "claimed").length, 1);
    b.stop();
  });
});

describe("S3: a clock due while nothing ran fires once, late", () => {
  test("every 5m from 13:00, released 13:02, picked up 13:23: one fire, due 13:20, first 13:05, 4 missed", async () => {
    const dir = tempFolder();
    const clock = new FakeClock(local(13, 0));
    const a = folderWindow(dir, { clock });
    assert.equal((await a.console.run({ text: "add --every 5m --for 1h" }, "person")).exit, 0);
    await clock.advance(2 * 60_000);
    a.stop();
    clock.sleep(21 * 60_000);

    const b = folderWindow(dir, { clock });
    const t1 = readTrigger(dir, "t1").record;
    const fired = t1.history.filter((h) => h.event === "fired");
    assert.equal(fired.length, 1, "one fire, not four");
    assert.equal(fired[0].dueAt, local(13, 20));
    assert.equal(fired[0].firstDueAt, local(13, 5));
    assert.equal(fired[0].missed, 4);
    assert.equal(fired[0].ranAt, local(13, 23));
    assert.equal(fired[0].by, b.runner.id);
    assert.equal(t1.fires, 1);
    assert.equal(t1.nextDueAt, local(13, 25));
    const block = triggerFiredBlock(t1, 120).map(stripAnsi).join("\n");
    assert.ok(block.includes("late by 18m · 4 due times missed while no process ran it · fired once"), block);
    assert.ok(surfaceText(b.calls).some((l) => l.includes("late by 18m")), surfaceText(b.calls).join("\n"));
    b.stop();
  });
});

describe("S4: a missed --at, and a missed command deadline", () => {
  test("(a) --at 14:00 released 13:50 and picked up 15:10 fires once, late by 1h 10m, and ends fired", async () => {
    const dir = tempFolder();
    const clock = new FakeClock(local(13, 0));
    const a = folderWindow(dir, { clock });
    assert.equal((await a.console.run({ text: "add --at 14:00" }, "person")).exit, 0);
    await clock.advance(50 * 60_000);
    a.stop();
    clock.sleep(80 * 60_000);

    const b = folderWindow(dir, { clock });
    const t1 = readTrigger(dir, "t1").record;
    assert.equal(t1.state, "fired");
    const fired = t1.history.filter((h) => h.event === "fired");
    assert.equal(fired.length, 1);
    assert.equal(fired[0].dueAt, local(14, 0));
    assert.equal(fired[0].ranAt, local(15, 10));
    const block = triggerFiredBlock(t1, 120).map(stripAnsi).join("\n");
    assert.ok(block.includes("late by 1h 10m · fired once"), block);
    b.stop();
  });

  test("(b) a command trigger whose deadline passed with no runner ends expired on pickup; no check runs", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const a = folderWindow(dir, { clock, script: () => ({ exit: 1 }) });
    assert.equal((await a.console.run({ text: "add --every 30s --for 1m -- false" }, "person")).exit, 0);
    a.stop();
    clock.sleep(5 * 60_000);

    const b = folderWindow(dir, { clock });
    const t1 = readTrigger(dir, "t1").record;
    assert.equal(t1.state, "expired");
    assert.equal(t1.history[t1.history.length - 1].detail, "its deadline passed while no process ran it");
    assert.equal(b.checks.calls.length, 0);
    const text = surfaceText(b.calls).join("\n");
    assert.ok(text.includes("trigger ended at its deadline without firing"), text);
    assert.ok(text.includes("its deadline passed while no process ran it"), text);
    b.stop();
  });
});
