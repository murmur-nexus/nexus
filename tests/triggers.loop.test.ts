// S9, S10: `/loop` is a front end over `add`. A plain loop is a waking clock (1m–24h,
// 8h by default); `until <command>:` is a command trigger that checks without the model
// and wakes once (1s–1h, 30m by default). Usage errors add nothing and say what each
// form costs.
process.env.TZ = "Europe/Amsterdam";

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { parseLoopCommand } from "../src/triggers/loop.js";
import { TriggerSet } from "../src/triggers/runner.js";
import { TriggerConsole } from "../src/triggers/console.js";
import { WakeQueue } from "../src/triggers/wake.js";
import { triggerStripLines } from "../src/triggers/render.js";
import { visibleWidth } from "../src/tui/index.js";
import { FakeClock, fakeDeps, fakeWakeTarget, recordingSurface, recordingWakeSurface, scriptedRunner, stripAnsi } from "./support/triggers.js";

const NOW = new Date(2026, 10, 22, 14, 0, 0).getTime();

function window(script: Parameters<typeof scriptedRunner>[1]) {
  const clock = new FakeClock(NOW);
  const runner = scriptedRunner(clock, script);
  const set = new TriggerSet(fakeDeps(clock, runner.runCheck));
  const console = new TriggerConsole(set, recordingSurface().surface, { cwd: "/work", now: clock.now });
  const target = fakeWakeTarget();
  const queue = new WakeQueue(set, target.target, recordingWakeSurface().surface, { now: clock.now });
  // A turn ends at once after each wake, as a quick answer would.
  const idleAfter = () => {
    target.set({ kind: "idle" });
    queue.poke();
  };
  return {
    clock, set, console, target, runner, idleAfter,
    stop: () => {
      queue.stop();
      console.stop();
    },
  };
}

describe("S10: /loop parsing", () => {
  test("5m say the time: a waking clock every 5 min, label every 5m, for 8h", () => {
    assert.deepEqual(parseLoopCommand("5m say the time", { now: NOW }), {
      kind: "add", label: "every 5m", clock: { kind: "every", everyMs: 300_000 }, forMs: 28_800_000, wake: "say the time",
    });
  });

  test("options before the interval; a colon in a plain loop's prompt is text", () => {
    assert.deepEqual(parseLoopCommand("--for 2h --label x 5m check: now", { now: NOW }), {
      kind: "add", label: "x", clock: { kind: "every", everyMs: 300_000 }, forMs: 7_200_000, wake: "check: now",
    });
    assert.deepEqual(parseLoopCommand(`--label "my loop" 5m --for 1h`, { now: NOW }), {
      kind: "add", label: "my loop", clock: { kind: "every", everyMs: 300_000 }, forMs: 28_800_000, wake: "--for 1h",
    }, "nothing after the interval is read as an option");
  });

  test("until: the command runs to the first ': ' outside quotes; the rest is the prompt, verbatim", () => {
    assert.deepEqual(parseLoopCommand(`30s until grep "a: b" log: report it`, { now: NOW }), {
      kind: "add", label: `until grep "a: b" log`, command: `grep "a: b" log`, everyMs: 30_000, forMs: 1_800_000, wake: "report it",
    });
    const r = parseLoopCommand("30s until true: say done: then /help me", { now: NOW }) as { command: string; wake: string; label: string };
    assert.equal(r.command, "true");
    assert.equal(r.wake, "say done: then /help me", "a /name in the prompt is text");
    assert.equal(r.label, "until true");
    const long = parseLoopCommand(`10s until test -f /a/very/long/path/that/goes/on/and/on/done: x`, { now: NOW }) as { label: string };
    assert.equal([...long.label].length, 40);
  });

  test("usage results add nothing and carry the usage text, naming the limit that was missed", () => {
    const cases: [string, RegExp][] = [
      ["", /needs an interval and a prompt/],
      ["5m", /needs a prompt/],
      ["5m   ", /needs a prompt/],
      ["30s say hi", /1m to 24h.*"30s"/],
      ["25h say hi", /1m to 24h.*"25h"/],
      ["30s until true", /needs ": " between the command and the prompt/],
      ["2h until true: x", /1s to 1h.*"2h"/],
      ["5x say hi", /interval written/],
      ["--bogus 5m hi", /takes --for, --label and --scope before the interval/],
      ["--for 25h 5m hi", /1m to 24h/],
      ["30s until : x", /needs a command/],
      ["30s until true:    ", /needs a prompt/],
    ];
    for (const [text, expected] of cases) {
      const r = parseLoopCommand(text, { now: NOW });
      assert.ok("usage" in r, `${JSON.stringify(text)} is refused`);
      assert.match((r as { usage: string }).usage, expected, text);
    }
    const { console, set, stop } = window(() => ({ exit: 1 }));
    for (const [text] of cases) {
      const answer = console.loop(text);
      assert.equal(answer.exit, 2, text);
      const said = answer.err.join("\n");
      assert.ok(said.includes("Each wake is a model turn and costs tokens"), said);
      assert.ok(said.includes("The cheaper way to wait"), said);
    }
    assert.equal(set.list().length, 0, "nothing was added");
    stop();
  });
});

describe("S10: what a loop answers, and its strip row", () => {
  test("the started line says each fire wakes the model and shows the cheaper form", () => {
    const { console, set, clock, stop } = window(() => ({ exit: 1 }));
    const answer = console.loop("5m say the time");
    assert.equal(answer.exit, 0);
    assert.equal(answer.out[0], "t1 loops every 5m until 22:00 · each fire wakes the model (a turn, and its tokens) · cheaper: /loop 5m until <command>: <prompt> · stop: /trigger cancel t1");
    assert.equal(set.get("t1")!.origin, "person");
    assert.equal(set.get("t1")!.state, "waiting", "no approval for the person's own loop");
    const until = console.loop("30s until test -f /tmp/x: say done");
    assert.equal(until.out[0], "t2 checks every 30s without the model and wakes it once · ends 14:30 · stop: /trigger cancel t2");

    const rows = triggerStripLines(set.live(), clock.now(), 100).map(stripAnsi);
    assert.equal(rows[0], "  ⧖ t1 every 5m · next 14:05 · ends 22:00 · 0 fires · wakes the model each fire");
    assert.ok(rows[1].startsWith("  ⧖ t2 until test -f /tmp/x · every 30s · ends 14:30 · "), rows[1]);
    assert.ok(rows[1].endsWith("· wakes the model once"), rows[1]);
    for (const row of triggerStripLines(set.live(), clock.now(), 60)) assert.ok(visibleWidth(row) <= 60, row);
    stop();
  });
});

describe("S9: /loop 30s until true: say done wakes once", () => {
  test("a command trigger every 30 s; over 5 min exactly one wake, carrying check 1; it ends fired", async () => {
    const { console, set, clock, target, idleAfter, stop } = window(() => ({ exit: 0 }));
    assert.equal(console.loop("30s until true: say done").exit, 0);
    const t1 = set.get("t1")!;
    assert.deepEqual(t1.source, { kind: "command", command: "true", cwd: "/work", everyMs: 30_000 });
    assert.deepEqual(t1.action, { kind: "wake", prompt: "say done", conversation: null });
    assert.equal(t1.label, "until true");
    for (let i = 0; i < 10; i++) {
      await clock.advance(30_000);
      idleAfter();
    }
    assert.equal(target.started.length, 1);
    assert.ok(target.started[0].text.startsWith("[trigger: until true] say done"));
    assert.ok(target.started[0].text.includes("check 1 of `true` exited 0"));
    assert.equal(set.get("t1")!.state, "fired");
    stop();
  });

  test("control: a command that always exits 1 runs 10 checks in 5 min and wakes nothing", async () => {
    const { console, clock, target, runner, idleAfter, stop } = window(() => ({ exit: 1 }));
    console.loop("30s until false: say done");
    for (let i = 0; i < 10; i++) {
      await clock.advance(i === 9 ? 29_999 : 30_000);
      idleAfter();
    }
    // Within the 5 minutes: the first check at the start, the tenth 4.5 min later.
    assert.equal(runner.calls.length, 10);
    assert.equal(target.started.length, 0);
    stop();
  });

  test("a plain loop wakes every interval, one turn per fire", async () => {
    const { console, clock, target, idleAfter, stop } = window(() => ({ exit: 1 }));
    console.loop("1m say the time");
    for (let i = 0; i < 3; i++) {
      await clock.advance(60_000);
      idleAfter();
    }
    assert.equal(target.started.length, 3);
    assert.ok(target.started.every((w) => w.text.startsWith("[trigger: every 1m] say the time")));
    stop();
  });
});
