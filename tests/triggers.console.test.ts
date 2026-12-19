// S10, S11: what the console puts on the screen for each event, and what `list` and
// `show` answer.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { TriggerSet } from "../src/triggers/runner.js";
import { TriggerConsole } from "../src/triggers/console.js";
import { ApprovalKey, approvalKeyPath, verifySeal } from "../src/triggers/seal.js";
import { formatResetTime } from "../src/quotaWindows.js";
import {
  FakeClock,
  fakeDeps,
  folderWindow,
  readTrigger,
  recordingSurface,
  scriptedRunner,
  settle,
  stripAnsi,
  surfaceText,
  tempFolder,
} from "./support/triggers.js";

function setup(script: Parameters<typeof scriptedRunner>[1]) {
  const clock = new FakeClock();
  const runner = scriptedRunner(clock, script);
  const set = new TriggerSet(fakeDeps(clock, runner.runCheck));
  const rec = recordingSurface();
  const console = new TriggerConsole(set, rec.surface, { cwd: "/work", now: clock.now });
  return { clock, runner, set, console, ...rec };
}

describe("S10: only state changes reach the transcript", () => {
  test("exits 1, 1, 127, 127, 0: one change line, one fire block, nothing else", async () => {
    const exits = [1, 1, 127, 127, 0];
    const { clock, console, calls, triggerSets } = setup((n) => ({ exit: exits[n - 1], output: `out ${n}` }));
    const answer = await console.run({ text: "add --every 5s --label build -- make check" }, "person");
    assert.equal(answer.exit, 0);
    assert.match(answer.out[0], /^added trigger t1 · build · every 5s · ends /);
    await clock.advance(30_000);

    assert.equal(calls.length, 2, JSON.stringify(calls, null, 1));
    assert.equal(calls[0].kind, "system");
    assert.ok(calls[0].text!.includes("check 3 exited 127 (check 2 exited 1)"), calls[0].text);
    assert.equal(calls[1].kind, "lines");
    const block = calls[1].lines!.map(stripAnsi);
    assert.ok(block[0].includes("trigger fired · t1"), block[0]);
    assert.ok(block[1].includes("check 5 exited 0"), block[1]);
    assert.ok(block[2].includes("last output: out 5"));

    // added, check, check, changed, check, fired
    assert.equal(triggerSets.length, 6);
    assert.equal(triggerSets[0].length, 1);
    assert.deepEqual(triggerSets[triggerSets.length - 1], []);
  });

  test("a deadline commits the timeout notice", async () => {
    const { clock, console, calls } = setup(() => ({ exit: 1 }));
    console.run({ text: "add --every 5s --for 20s -- false" }, "person");
    await clock.advance(21_000);
    assert.equal(calls.length, 1);
    assert.ok(stripAnsi(calls[0].lines!.join("\n")).includes("ended at its deadline without firing · t1"));
  });

  test("the person's own cancel is answered, not echoed; a capsule's cancel reaches the transcript", async () => {
    const { console, calls } = setup(() => ({ exit: 1, takesMs: Infinity }));
    console.run({ text: "add -- false" }, "person");
    console.run({ text: "add -- false" }, "person");
    const mine = await console.run({ text: "cancel t1 --yes" }, "person");
    assert.deepEqual(mine, { exit: 0, out: ["cancelled trigger t1 · false"], err: [] });
    assert.equal(calls.length, 0);
    const theirs = await console.run({ argv: ["cancel", "t2", "--yes"] }, "capsule");
    assert.equal(theirs.exit, 0);
    assert.deepEqual(calls.map((c) => c.text), ["cancelled trigger t2 · false"]);
    assert.deepEqual(await console.run({ text: "cancel t2" }, "person"), { exit: 1, out: [], err: ["t2 is already cancelled"] });
  });

  test("a capsule's request raises the approval warning; approve and refuse from the capsule are refused", async () => {
    const { console, calls, runner } = setup(() => ({ exit: 1, takesMs: Infinity }));
    const asked = await console.run({ argv: ["add", "--every", "1s", "--", "test -f x"] }, "capsule");
    assert.equal(asked.exit, 0);
    assert.match(asked.out[0], /awaits approval/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, "warning");
    assert.ok(calls[0].detail!.includes("test -f x"));
    assert.deepEqual(await console.run({ argv: ["approve", "t1"] }, "capsule"), { exit: 2, out: [], err: ["approve t1 in the nexus window: /trigger approve t1"] });
    assert.deepEqual(await console.run({ argv: ["refuse", "t1"] }, "capsule"), { exit: 2, out: [], err: ["refuse t1 in the nexus window: /trigger refuse t1"] });
    assert.equal(runner.calls.length, 0);
    assert.equal((await console.run({ text: "approve t1" }, "person")).exit, 0);
    assert.equal(runner.calls.length, 1);
    console.stop();
  });

  test("a usage error answers exit 2 with the usage", async () => {
    const { console } = setup(() => ({ exit: 1 }));
    const r = await console.run({ text: "add --every 5x -- true" }, "person");
    assert.equal(r.exit, 2);
    assert.match(r.err[0], /--every/);
    assert.ok(!r.err.join("\n").includes("usage:"), "a duration error carries no usage block");
  });

  test("S8: a usage error carries the usage of the place it was typed in", async () => {
    const { console } = setup(() => ({ exit: 1 }));
    const mine = await console.run({ text: "add --bogus -- true" }, "person");
    assert.equal(mine.exit, 2);
    const mineText = mine.err.join("\n");
    assert.ok(mineText.includes("unknown option --bogus"), mineText);
    assert.ok(mineText.includes("usage: trigger add"), mineText);
    assert.ok(!mineText.includes("nexus"), mineText);
    assert.ok(mineText.includes("approve <id>"), mineText);

    const theirs = await console.run({ argv: ["add", "--bogus", "--", "true"] }, "capsule");
    assert.equal(theirs.exit, 2);
    const theirText = theirs.err.join("\n");
    assert.ok(theirText.includes("usage: nexus trigger"), theirText);
    assert.ok(!theirText.includes("approve <id>"), theirText);
  });
});

describe("S6: cancel asks first", () => {
  test("without --yes nothing changes and the answer names the label; with --yes it ends", async () => {
    const { clock, console, set, calls, runner } = setup(() => ({ exit: 1 }));
    assert.equal((await console.run({ text: `add --every 5s --label "deploy finished" -- false` }, "person")).exit, 0);
    assert.equal((await console.run({ argv: ["add", "--every", "5s", "--label", "theirs", "--", "false"] }, "capsule")).exit, 0);
    await settle(); // t1's first check has finished
    const warnings = calls.length; // the approval warning for t2
    const question = "cancel trigger t1 · deploy finished? nothing was cancelled; pass --yes to cancel it without a terminal";

    const mine = await console.run({ text: "cancel t1" }, "person");
    assert.deepEqual(mine, { exit: 1, out: [], err: [question], confirm: { id: "t1", label: "deploy finished" } });
    assert.equal(set.get("t1")!.state, "waiting");
    const before = set.get("t1")!.checks;
    await clock.advance(15_000);
    assert.equal(set.get("t1")!.checks, before + 3, "its checks go on");
    assert.equal(calls.length, warnings, "nothing reached the transcript");

    const theirs = await console.run({ argv: ["cancel", "t1"] }, "capsule");
    assert.deepEqual(theirs, mine);
    assert.equal(set.get("t1")!.state, "waiting");
    assert.equal(calls.length, warnings);

    const done = await console.run({ text: "cancel t1 --yes" }, "person");
    assert.deepEqual(done, { exit: 0, out: ["cancelled trigger t1 · deploy finished"], err: [] });
    assert.equal(set.get("t1")!.state, "cancelled");
    assert.equal(calls.length, warnings, "the person's own cancel is answered in place");
    const checks = set.get("t1")!.checks;
    const ran = runner.calls.length;
    await clock.advance(60_000);
    assert.equal(set.get("t1")!.checks, checks);
    assert.equal(runner.calls.length, ran, "no check after the cancel");

    const capsuleCancel = await console.run({ argv: ["cancel", "t2", "--yes"] }, "capsule");
    assert.equal(capsuleCancel.exit, 0);
    assert.equal(set.get("t2")!.state, "cancelled");
    assert.deepEqual(calls.slice(warnings).map((c) => c.text), ["cancelled trigger t2 · theirs"]);

    assert.deepEqual(await console.run({ text: "cancel t1" }, "person"), { exit: 1, out: [], err: ["t1 is already cancelled"] });
    assert.deepEqual(await console.run({ text: "cancel t9" }, "person"), { exit: 1, out: [], err: ["no trigger t9 in this window"] });
  });

  test("a trigger awaiting approval asks too, and the label is drawn as the strip draws it", async () => {
    const { console, set } = setup(() => ({ exit: 1 }));
    console.run({ argv: ["add", "--label", "a\tb", "--", "false"] }, "capsule");
    const r = await console.run({ argv: ["cancel", "t1"] }, "capsule");
    assert.deepEqual(r.confirm, { id: "t1", label: "a b" });
    assert.equal(set.get("t1")!.state, "awaiting-approval");
    console.stop();
  });
});

describe("S11: list and show", () => {
  test("list: live first, then ended newest first, one line each with id, state and label", async () => {
    const { clock, console } = setup((n) => (n <= 2 ? { exit: 0 } : { exit: 1, takesMs: Infinity }));
    console.run({ text: "add --label first -- true" }, "person"); // t1 fires at once
    await clock.advance(1_000);
    console.run({ text: "add --label second -- true" }, "person"); // t2 fires a second later
    await clock.advance(1_000);
    console.run({ text: "add --label third -- sleep 99" }, "person"); // t3 waits
    console.run({ argv: ["add", "--label", "fourth", "--", "x"] }, "capsule"); // t4 awaits
    const lines = (await console.run({ text: "list" }, "person")).out;
    assert.equal(lines.length, 4);
    assert.deepEqual(lines.map((l) => l.split(/\s+/).slice(0, 3)), [
      ["t3", "waiting", "third"],
      ["t4", "awaiting-approval", "fourth"],
      ["t2", "fired", "second"],
      ["t1", "fired", "first"],
    ]);
    assert.deepEqual((await console.run({ text: "" }, "person")).out, lines, "bare /trigger lists");
    console.stop();
  });

  test("show: command, folder, origin, interval, deadline, checks, last exit, last output, history with times", async () => {
    const { clock, console } = setup((n) => ({ exit: n === 2 ? 0 : 3, output: `line ${n}` }));
    console.run({ text: `add --every 5s --label "the label" -- test -f "/tmp/a b"` }, "person");
    await clock.advance(10_000);
    const r = await console.run({ text: "show t1" }, "person");
    assert.equal(r.exit, 0);
    const text = r.out.join("\n");
    for (const part of [
      "t1 · the label",
      `command:     test -f "/tmp/a b"`,
      "folder:      /work",
      "origin:      person",
      "every:       5s",
      "deadline:",
      "state:       fired",
      "checks:      2",
      "last exit:   0",
      "last output: line 2",
      "history:",
      "added",
      "fired  due ",
      "· check 2 exited 0",
      "+5s",
    ]) {
      assert.ok(text.includes(part), `${part}\n---\n${text}`);
    }
  });

  test("show of an unknown id", async () => {
    const { console } = setup(() => ({ exit: 1 }));
    assert.deepEqual(await console.run({ text: "show t9" }, "person"), { exit: 1, out: [], err: ["no trigger t9 in this window"] });
    assert.deepEqual((await console.run({ text: "list" }, "person")).out, ["no triggers in this window"]);
  });
});

describe("45684a52: a window over a work folder", () => {
  test("S10: renew --for 2h moves the deadline, records it and seals it; an ended trigger refuses", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const w = folderWindow(dir, { clock, script: (n) => ({ exit: n === 1 ? 1 : 0, takesMs: n === 1 ? Infinity : 0 }) });
    w.console.run({ text: "add --every 5s --label deploy -- false" }, "person");
    clock.sleep(60_000);
    const answer = await w.console.run({ text: "renew t1 --for 2h" }, "person");
    const ends = formatResetTime(clock.now() + 7_200_000, clock.now());
    assert.deepEqual(answer, { exit: 0, out: [`renewed trigger t1 · deploy · ends ${ends}`], err: [] });
    const { record, approval } = readTrigger(dir, "t1");
    assert.equal(record.lifetime.deadlineAt, clock.now() + 7_200_000);
    assert.equal(record.lifetime.forMs, 7_200_000);
    assert.equal(record.history[record.history.length - 1].event, "renewed");
    assert.equal(record.history[record.history.length - 1].detail, `ends ${ends}`);
    assert.ok(verifySeal(new ApprovalKey(approvalKeyPath(), dir).get(false), record, approval));

    assert.equal((await w.console.run({ text: "cancel t1 --yes" }, "person")).exit, 0);
    assert.deepEqual(await w.console.run({ text: "renew t1" }, "person"), { exit: 1, out: [], err: ["t1 is already cancelled; add it again"] });
    w.console.run({ text: "add --at +1h" }, "person");
    const at = await w.console.run({ text: "renew t2" }, "person");
    assert.equal(at.exit, 1);
    assert.match(at.err[0], /^t2 fires at \d\d:\d\d; an --at trigger has no deadline to renew$/);
    w.stop();
  });

  test("S10: renewing a fired trigger is refused with its own line", async () => {
    const dir = tempFolder();
    const w = folderWindow(dir, { script: () => ({ exit: 0 }) });
    w.console.run({ text: "add --every 5s -- true" }, "person");
    await w.clock.advance(0);
    assert.equal(readTrigger(dir, "t1").record.state, "fired");
    assert.deepEqual(await w.console.run({ text: "renew t1" }, "person"), { exit: 1, out: [], err: ["t1 is already fired; add it again"] });
    w.stop();
  });

  test("S10: the last stretch is said once in the transcript, and again after a renewal's new last stretch", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const w = folderWindow(dir, { clock, script: () => ({ exit: 1, takesMs: Infinity }) });
    w.console.run({ text: "add --every 30s --for 30m --label deploy -- false" }, "person");
    await clock.advance(25 * 60_000);
    await clock.advance(10_000);
    const near = surfaceText(w.calls).filter((l) => l.startsWith("t1 deploy ends at"));
    assert.equal(near.length, 1, surfaceText(w.calls).join("\n"));
    // The last stretch of a 30m lifetime is its last fifth: 6m.
    assert.match(near[0], /^t1 deploy ends at \d\d:\d\d, in 6m · renew: \/trigger renew t1$/);
    w.console.run({ text: "renew t1 --for 10m" }, "person");
    await clock.advance(9 * 60_000);
    assert.equal(surfaceText(w.calls).filter((l) => l.startsWith("t1 deploy ends at")).length, 2);
    w.stop();
  });

  test("the first project add says what project scope means, once; a session add does not", async () => {
    const dir = tempFolder();
    const w = folderWindow(dir, { script: () => ({ exit: 1, takesMs: Infinity }) });
    const notice = "project triggers keep their place when this window closes: they run while a nexus window is open on this folder or a transit daemon runs for it, and pause otherwise";
    assert.deepEqual((await w.console.run({ text: "add --scope session --every 5s -- false" }, "person")).out.slice(1), []);
    assert.deepEqual((await w.console.run({ text: "add --every 5s -- false" }, "person")).out.slice(1), [notice]);
    assert.deepEqual((await w.console.run({ text: "add --every 5s -- false" }, "person")).out.slice(1), []);
    const listed = (await w.console.run({ text: "list" }, "person")).out;
    assert.ok(listed[0].endsWith(" · session · run by this window"), listed[0]);
    assert.ok(listed[1].endsWith(" · project · run by this window"), listed[1]);
    w.stop();
  });

  test("/loop is session-scoped unless told otherwise", () => {
    const dir = tempFolder();
    const w = folderWindow(dir, { conversation: "ctx_A", script: () => ({ exit: 1, takesMs: Infinity }) });
    assert.equal(w.console.loop("5m say hi").exit, 0);
    assert.equal(w.console.loop("--scope project 5m say hi").exit, 0);
    const [t1, t2] = [readTrigger(dir, "t1").record, readTrigger(dir, "t2").record];
    assert.equal(t1.scope, "session");
    assert.equal(t1.owner, w.runner.id);
    assert.deepEqual(t1.action, { kind: "wake", prompt: "say hi", conversation: "ctx_A" });
    assert.equal(t2.scope, "project");
    assert.equal(t2.owner, null);
    w.stop();
  });
});

describe("2afa6e32 S11: a board source and a transit-event action in a window", () => {
  test("the add answer and its effect line; a moved card is one dim line; an unchanged reading adds none; the fire block carries the event's lines", async () => {
    const { tempFolder, folderWindow, until, FakeClock: Clock } = await import("./support/triggers.js");
    const dir = tempFolder();
    const card = { cardId: "crd_4", number: 4, title: "Fix login" };
    const event3 = { cardId: "crd_3", number: 3, title: "Ship it" };
    const stages = ["Work", "Work", "Test", "Test", "Review"];
    let n = 0;
    const recorded: { actor: string; note: string }[] = [];
    const board: import("../src/triggers/board.js").TriggerBoardDeps = {
      user: () => "ann",
      resolve: async (req) => ({
        project: req.project,
        presetFile: `${req.project}/.nexus/transit/preset.yaml`,
        card,
        event: req.event ? { name: req.event.name, card: event3, confirms: { stage: "Test", to: "Done" }, raises: false, named: true } : null,
      }),
      read: async () => {
        const stage = stages[Math.min(n++, stages.length - 1)];
        const detail = `card 4 is in ${stage}`;
        return stage === "Review"
          ? { kind: "met", detail, stage, cursor: null, card, event: null }
          : { kind: "reading", detail, stage, cursor: null };
      },
      record: async (_action, ctx) => {
        recorded.push({ actor: ctx.actor, note: ctx.note });
        return { ok: true, eventId: "evt_7", lines: ['recorded "pr-merged" on card 3 (evt_7)', "card 3 was waiting for it in Test; the next tick confirms it and moves it on to Done"] };
      },
    };
    const clock = new Clock();
    const w = folderWindow(dir, { clock, board });
    const answer = await w.console.run({ text: "add --card 4 --reaches Review --transit-event pr-merged --event-card 3" }, "person");
    assert.equal(answer.exit, 0, answer.err.join("\n"));
    assert.match(answer.out[0], /^added trigger t1 · card 4 reaches Review · checks the board every 30s · ends [^·]+ · records "pr-merged" on card 3$/);
    assert.equal(answer.out[1], "it can confirm card 3's wait in Test and move it on to Done");
    await until("reading 1", () => w.set.get("t1")!.checks === 1);
    const quiet = w.calls.length;
    await w.clock.advance(30_000);
    await until("reading 2", () => w.set.get("t1")!.checks === 2);
    assert.equal(w.calls.length, quiet, "an unchanged reading adds no line");
    await w.clock.advance(30_000);
    await until("reading 3", () => w.set.get("t1")!.checks === 3);
    const changes = w.calls.filter((c) => c.kind === "system" && c.text?.includes("is now in"));
    assert.deepEqual(changes.map((c) => c.text), ["t1 card 4 reaches Review: card 4 is now in Test (was in Work)"]);
    await w.clock.advance(60_000);
    await until("the fire", () => w.set.get("t1")!.state === "fired");
    assert.deepEqual(recorded, [{ actor: "ann via nexus trigger t1", note: "trigger t1 · card 4 reaches Review: card 4 · Fix login reached Review (check 5)" }]);
    const block = w.calls.find((c) => c.kind === "lines" && c.lines?.some((l) => l.includes("trigger fired")));
    const text = (block?.lines ?? []).map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim());
    assert.ok(text.includes("card 4 · Fix login reached Review (check 5)"), text.join("\n"));
    assert.ok(text.includes('recorded "pr-merged" on card 3 (evt_7)'), text.join("\n"));
    assert.ok(text.includes("card 3 was waiting for it in Test; the next tick confirms it and moves it on to Done"), text.join("\n"));
    w.stop();
  });
});
