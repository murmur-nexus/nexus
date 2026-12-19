// S6, S7, S8: clock sources in the runner. `--at` fires once, `--cron` fires at each
// matching minute, a sleep's missed due times fire once and late, no clock timer is
// armed for more than 60 s, and a repeating clock ends at its deadline saying how often
// it fired.
process.env.TZ = "Europe/Amsterdam";

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { TriggerSet } from "../src/triggers/runner.js";
import { TriggerConsole } from "../src/triggers/console.js";
import { triggerExpiredBlock, triggerShowLines } from "../src/triggers/render.js";
import { localZone } from "../src/triggers/clock.js";
import { FakeClock, fakeDeps, recordingSurface, scriptedRunner, stripAnsi } from "./support/triggers.js";
import type { TriggerRecord } from "../src/triggers/record.js";

const local = (h: number, m: number, s = 0) => new Date(2026, 10, 22, h, m, s).getTime();

function setup(start: number) {
  const clock = new FakeClock(start);
  const runner = scriptedRunner(clock, () => ({ exit: 1 }));
  const set = new TriggerSet(fakeDeps(clock, runner.runCheck));
  const { surface, calls } = recordingSurface();
  const console = new TriggerConsole(set, surface, { cwd: "/work", now: clock.now });
  return { clock, set, console, calls, runner };
}

const fires = (r: TriggerRecord) => r.history.filter((h) => h.event === "fired");

describe("S6: --at fires once", () => {
  test("nothing at 29 min, one fire by 31 min with its due and run times, nothing more over 3 h", async () => {
    const { clock, set, console, runner } = setup(local(13, 0));
    const answer = await console.run({ text: "add --at 13:30 --label standup" }, "person");
    assert.equal(answer.exit, 0, answer.err.join("\n"));
    await clock.advance(29 * 60_000);
    assert.equal(fires(set.get("t1")!).length, 0);
    await clock.advance(2 * 60_000);
    const t1 = set.get("t1")!;
    const fired = fires(t1);
    assert.equal(fired.length, 1);
    assert.equal(fired[0].dueAt, local(13, 30));
    assert.ok(fired[0].ranAt! >= fired[0].dueAt!);
    assert.equal(t1.state, "fired");
    assert.equal(t1.fires, 1);
    assert.equal(t1.nextDueAt, null);
    await clock.advance(3 * 3_600_000);
    assert.equal(fires(set.get("t1")!).length, 1);
    assert.equal(runner.calls.length, 0, "a clock runs no command");
    assert.ok(clock.delays.length > 0);
    assert.ok(clock.delays.every((ms) => ms <= 60_000), `every timer ≤ 60 s: ${Math.max(...clock.delays)}`);
    assert.equal(clock.pending(), 0);
    console.stop();
  });

  test("the fire block of a clock that tells the person says the fire and when it was due and ran", async () => {
    const { clock, console, calls } = setup(local(13, 0));
    console.run({ text: "add --at 13:01 --label standup" }, "person");
    await clock.advance(60_000);
    const block = calls.find((c) => c.kind === "lines")!.lines!.map(stripAnsi);
    assert.deepEqual(block, ["  ● trigger fired · t1 standup", "    due at 13:01", "    due 13:01:00 · ran 13:01:00"]);
    console.stop();
  });
});

describe("S7: --cron fires twice", () => {
  test("*/5 from 13:02:30: fires due 13:05 and 13:10, next 13:15, and show lists both", async () => {
    const { clock, set, console } = setup(local(13, 2, 30));
    const answer = await console.run({ text: `add --cron "*/5 * * * *" --for 1h` }, "person");
    assert.equal(answer.exit, 0, answer.err.join("\n"));
    assert.equal(set.get("t1")!.nextDueAt, local(13, 5));
    await clock.advance(9 * 60_000);
    const t1 = set.get("t1")!;
    const fired = fires(t1);
    assert.deepEqual(fired.map((f) => f.dueAt), [local(13, 5), local(13, 10)]);
    for (const f of fired) assert.ok(f.ranAt! - f.dueAt! < 60_000 && f.ranAt! >= f.dueAt!);
    assert.equal(t1.state, "waiting");
    assert.equal(t1.fires, 2);
    assert.equal(t1.nextDueAt, local(13, 15));
    const show = triggerShowLines(t1, clock.now());
    assert.equal(show.filter((l) => /fired {2}due 13:05:00 · ran 13:05:/.test(l)).length, 1, show.join("\n"));
    assert.equal(show.filter((l) => /fired {2}due 13:10:00 · ran 13:10:/.test(l)).length, 1, show.join("\n"));
    assert.ok(show.includes(`source:      cron */5 * * * * (${localZone()})`), show.join("\n"));
    assert.ok(show.includes("fires:       2"));
    assert.ok(show.includes("next:        13:15"));
    assert.ok(clock.delays.every((ms) => ms <= 60_000));
    console.stop();
    assert.equal(clock.pending(), 0);
  });
});

describe("S8: catching up after a sleep", () => {
  test("every 5m from 13:00, asleep until 13:23: one fire, due 13:20, ran 13:23, 4 due times, late by 18m, next 13:25", async () => {
    const { clock, set, console } = setup(local(13, 0));
    console.run({ text: "add --every 5m" }, "person");
    assert.equal(clock.pending(), 1);
    clock.sleep(23 * 60_000);
    await clock.runDue();
    const t1 = set.get("t1")!;
    const fired = fires(t1);
    assert.equal(fired.length, 1);
    assert.equal(fired[0].dueAt, local(13, 20));
    assert.equal(fired[0].ranAt, local(13, 23));
    assert.equal(t1.nextDueAt, local(13, 25));
    assert.equal(t1.fires, 1);
    // The fire stands for the 4 due times 13:05–13:20, late by 18m from the first (45684a52).
    assert.equal(fired[0].missed, 4);
    assert.equal(fired[0].firstDueAt, local(13, 5));
    assert.ok(triggerShowLines(t1, clock.now()).some((l) => l.includes("due 13:20:00 · ran 13:23:00 (late by 18m, 4 missed)")));
    console.stop();
  });

  test("an --at slept past its due time ends expired without firing: no fire after the deadline", async () => {
    const { clock, set, console } = setup(local(13, 0));
    console.run({ text: "add --at 13:30" }, "person");
    clock.sleep(45 * 60_000);
    await clock.runDue();
    const t1 = set.get("t1")!;
    assert.equal(t1.state, "expired");
    assert.equal(t1.fires, 0);
    console.stop();
  });
});

describe("a repeating clock's deadline", () => {
  test("every 1m for 6m: six fires, the last at the deadline, then expired with the fired-times notice", async () => {
    const { clock, set, console, calls } = setup(local(13, 0));
    console.run({ text: "add --every 1m --for 6m --label tick" }, "person");
    await clock.advance(10 * 60_000);
    const t1 = set.get("t1")!;
    assert.equal(t1.fires, 6);
    assert.equal(t1.state, "expired");
    assert.ok(fires(t1).every((f) => f.dueAt! <= t1.lifetime.deadlineAt));
    const notice = calls.filter((c) => c.kind === "lines").at(-1)!.lines!.map(stripAnsi);
    assert.deepEqual(notice, ["  ◇ trigger reached its deadline · t1 tick · fired 6 times"]);
    assert.deepEqual(triggerExpiredBlock(t1, 100).map(stripAnsi), notice);
    assert.equal(clock.pending(), 0);
    console.stop();
  });

  test("the first fire comes one interval after the start, never at once", async () => {
    const { clock, set, console } = setup(local(13, 0));
    console.run({ text: "add --every 5m" }, "person");
    await clock.advance(4 * 60_000 + 59_000);
    assert.equal(set.get("t1")!.fires, 0);
    await clock.advance(1_000);
    assert.equal(set.get("t1")!.fires, 1);
    console.stop();
  });

  test("a command trigger's fire records the start its check was scheduled for and when it finished", async () => {
    const clock = new FakeClock(local(13, 0));
    const runner = scriptedRunner(clock, (n) => (n === 3 ? { exit: 0, takesMs: 2_000 } : { exit: 1 }));
    const set = new TriggerSet(fakeDeps(clock, runner.runCheck));
    set.add({ label: "x", command: "true", cwd: "/w", everyMs: 10_000, forMs: 600_000 }, "person");
    await clock.advance(60_000);
    const t1 = set.get("t1")!;
    const fire = fires(t1)[0];
    assert.equal(fire.dueAt, local(13, 0, 20), "the third check was planned for start + 2 × every");
    assert.equal(fire.ranAt, local(13, 0, 22), "and finished 2 s later");
    assert.equal(t1.fires, 1);
    set.stop();
  });
});

// A real timer calls back a little after the moment it was armed for. These clocks' timers
// all run LATE_MS late, so no step lands on a due millisecond: a due time that equals the
// deadline (every --at, a repeating clock's last fire) is already a few ms past when its
// step runs, and must still fire.
describe("timers that run late", () => {
  const LATE_MS = 5;

  function lateSetup(start: number) {
    const clock = new FakeClock(start);
    const runner = scriptedRunner(clock, () => ({ exit: 1 }));
    const deps = fakeDeps(clock, runner.runCheck);
    const set = new TriggerSet({ ...deps, setTimer: (fn, ms) => clock.setTimer(fn, ms + LATE_MS) });
    const { surface, calls } = recordingSurface();
    const console = new TriggerConsole(set, surface, { cwd: "/work", now: clock.now });
    return { clock, set, console, calls };
  }

  test("--at 13:30 fires once, LATE_MS after its due time, and ends fired", async () => {
    const { clock, set, console, calls } = lateSetup(local(13, 0));
    assert.equal((await console.run({ text: "add --at 13:30 --label standup" }, "person")).exit, 0);
    await clock.advance(31 * 60_000);
    const t1 = set.get("t1")!;
    assert.equal(t1.state, "fired");
    assert.equal(t1.fires, 1);
    const [fire] = fires(t1);
    assert.equal(fire.dueAt, local(13, 30));
    assert.equal(fire.ranAt! - fire.dueAt!, LATE_MS);
    const block = calls.filter((c) => c.kind === "lines").at(-1)!.lines!.map(stripAnsi);
    assert.equal(block[0], "  ● trigger fired · t1 standup");
    assert.equal(clock.pending(), 0);
    console.stop();
  });

  test("--every 5m --for 15m fires 3 times, the third at the deadline, then ends expired", async () => {
    const { clock, set, console, calls } = lateSetup(local(13, 0));
    assert.equal((await console.run({ text: "add --every 5m --for 15m --label tick" }, "person")).exit, 0);
    await clock.advance(20 * 60_000);
    const t1 = set.get("t1")!;
    assert.equal(t1.fires, 3);
    assert.deepEqual(fires(t1).map((f) => f.dueAt), [local(13, 5), local(13, 10), local(13, 15)]);
    assert.equal(fires(t1)[2].dueAt, t1.lifetime.deadlineAt);
    assert.equal(t1.state, "expired");
    const notice = calls.filter((c) => c.kind === "lines").at(-1)!.lines!.map(stripAnsi);
    assert.deepEqual(notice, ["  ◇ trigger reached its deadline · t1 tick · fired 3 times"]);
    assert.equal(clock.pending(), 0);
    console.stop();
  });

  test("an --at slept past by 2 min ends expired without a fire", async () => {
    const { clock, set, console } = lateSetup(local(13, 0));
    console.run({ text: "add --at 13:30" }, "person");
    await clock.advance(29 * 60_000);
    clock.sleep(3 * 60_000); // asleep from 13:29 to 13:32: the due time is 2 min behind
    await clock.runDue();
    const t1 = set.get("t1")!;
    assert.equal(t1.state, "expired");
    assert.equal(t1.fires, 0);
    assert.equal(clock.pending(), 0);
    console.stop();
  });
});
