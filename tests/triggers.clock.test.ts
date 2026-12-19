// S15 (clock half): `--at` times from a local 13:00, five-field cron with names and the
// Vixie day rule, cron due times across a DST change, and the cron deadline refusal.
process.env.TZ = "Europe/Amsterdam";

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { atInRange, clockTime, cronMatches, latestDue, nextCronDue, nextDue, parseAtTime, parseCron, type CronSchedule } from "../src/triggers/clock.js";
import { parseTriggerCommand } from "../src/triggers/parse.js";

const local = (y: number, mo: number, d: number, h: number, mi: number, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();
const NOW = local(2026, 11, 22, 13, 0);

function cron(expr: string): CronSchedule {
  const s = parseCron(expr);
  assert.ok(!("usage" in s), `parses: ${expr}`);
  return s as CronSchedule;
}

describe("--at", () => {
  test("HH:MM is the next time the clock reads it, strictly after now", () => {
    assert.equal(parseAtTime("12:00", NOW), local(2026, 11, 23, 12, 0), "12:00 has passed: tomorrow");
    assert.equal(parseAtTime("13:00", NOW), local(2026, 11, 23, 13, 0), "13:00 is now, not after it: tomorrow");
    assert.equal(parseAtTime("13:30", NOW), local(2026, 11, 22, 13, 30));
    assert.equal(parseAtTime("9:05", NOW), local(2026, 11, 23, 9, 5));
  });

  test("a full local date and time, with a space or a T; +<d> from now", () => {
    assert.equal(parseAtTime("2026-11-22T14:15", NOW), local(2026, 11, 22, 14, 15));
    assert.equal(parseAtTime("2026-11-22 14:15", NOW), local(2026, 11, 22, 14, 15));
    assert.equal(parseAtTime("+90m", NOW), local(2026, 11, 22, 14, 30));
  });

  test("anything else is not a time", () => {
    for (const bad of ["25:00", "13:60", "1pm", "2026-02-30 10:00", "2026-13-01 10:00", "+90", "+1.5h", "tomorrow", ""]) {
      assert.equal(parseAtTime(bad, NOW), null, bad);
    }
  });

  test("the range: after now and at most 24h ahead", () => {
    assert.ok(atInRange(NOW + 1, NOW));
    assert.ok(atInRange(NOW + 86_400_000, NOW));
    assert.ok(!atInRange(NOW, NOW));
    assert.ok(!atInRange(NOW + 86_400_001, NOW));
  });

  test("through the parser: the due time, a lifetime ending there, and the default label", () => {
    const r = parseTriggerCommand({ text: "add --at 13:30" }, { now: NOW }) as { clock: { kind: string; at: number }; forMs: number; label: string };
    assert.deepEqual(r.clock, { kind: "at", at: local(2026, 11, 22, 13, 30) });
    assert.equal(r.forMs, 30 * 60_000);
    assert.equal(r.label, "at 13:30");
    const quoted = parseTriggerCommand({ text: `add --at "2026-11-22 14:15"` }, { now: NOW }) as { clock: { at: number } };
    assert.equal(quoted.clock.at, local(2026, 11, 22, 14, 15));
  });
});

describe("--cron", () => {
  test("0 9 * * mon-fri matches only weekdays at 09:00", () => {
    const s = cron("0 9 * * mon-fri");
    // 2026-11-23 is a Monday.
    for (let d = 23; d <= 27; d++) assert.ok(cronMatches(s, local(2026, 11, d, 9, 0)), `weekday ${d}`);
    assert.ok(!cronMatches(s, local(2026, 11, 28, 9, 0)), "Saturday");
    assert.ok(!cronMatches(s, local(2026, 11, 29, 9, 0)), "Sunday");
    assert.ok(!cronMatches(s, local(2026, 11, 23, 9, 1)));
    assert.ok(!cronMatches(s, local(2026, 11, 23, 10, 0)));
    assert.deepEqual(cron("0 9 * * MON-Fri"), { ...s, expr: "0 9 * * MON-Fri" }, "names in any case");
  });

  test("0 0 1 * 0: both day fields restricted, so the 1st of a month or any Sunday", () => {
    const s = cron("0 0 1 * 0");
    assert.ok(cronMatches(s, local(2026, 12, 1, 0, 0)), "Tuesday the 1st");
    assert.ok(cronMatches(s, local(2026, 11, 29, 0, 0)), "Sunday the 29th");
    assert.ok(!cronMatches(s, local(2026, 11, 30, 0, 0)), "Monday the 30th");
    assert.ok(cronMatches(cron("0 0 1 * 7"), local(2026, 11, 29, 0, 0)), "7 is Sunday too");
  });

  test("steps, lists, ranges and month names", () => {
    const s = cron("*/15 8-10,14 * jan,nov *");
    assert.ok(cronMatches(s, local(2026, 11, 22, 8, 45)));
    assert.ok(cronMatches(s, local(2026, 11, 22, 14, 0)));
    assert.ok(!cronMatches(s, local(2026, 11, 22, 11, 0)));
    assert.ok(!cronMatches(s, local(2026, 12, 22, 8, 0)), "December is not listed");
    assert.ok(cronMatches(cron("5/20 * * * *"), local(2026, 11, 22, 13, 45)), "5/20 is 5-59/20");
  });

  test("macros, a seconds field, too few fields and out-of-range values are usage errors", () => {
    const usage = (expr: string) => {
      const s = parseCron(expr);
      assert.ok("usage" in s, expr);
      return (s as { usage: string }).usage;
    };
    assert.match(usage("@daily"), /no macro like @daily/);
    assert.match(usage("* * *"), /five fields/);
    assert.match(usage("0 0 9 * * *"), /five fields/);
    assert.match(usage("61 * * * *"), /minute takes 0-59.*"61"/);
    assert.match(usage("0 24 * * *"), /hour takes 0-23/);
    assert.match(usage("0 0 0 * *"), /day-of-month takes 1-31/);
    assert.match(usage("0 0 * 13 *"), /month takes 1-12 or jan-dec/);
    assert.match(usage("0 0 * * 8"), /day-of-week takes 0-7/);
    assert.match(usage("*/0 * * * *"), /minute/);
    assert.match(usage("5-1 * * * *"), /minute/);
  });

  test("due times are second 0 of each matching minute after the start", () => {
    const s = cron("*/5 * * * *");
    const start = local(2026, 11, 22, 13, 2, 30);
    assert.equal(nextCronDue(s, start, start + 3_600_000), local(2026, 11, 22, 13, 5));
    assert.equal(nextCronDue(s, local(2026, 11, 22, 13, 5), start + 3_600_000), local(2026, 11, 22, 13, 10), "strictly after");
    assert.equal(nextCronDue(cron("0 9 * * *"), local(2026, 11, 22, 10, 0), local(2026, 11, 22, 11, 0)), null);
  });

  test("clocks going back: a local time that occurs twice fires at both instants", () => {
    // Europe/Amsterdam leaves summer time at 03:00 CEST on 2026-10-25: 02:30 happens twice.
    const s = cron("30 2 * * *");
    const before = local(2026, 10, 25, 1, 0);
    const first = nextCronDue(s, before, before + 6 * 3_600_000)!;
    const second = nextCronDue(s, first, before + 6 * 3_600_000)!;
    assert.equal(clockTime(first), "02:30:00");
    assert.equal(clockTime(second), "02:30:00");
    assert.equal(second - first, 3_600_000, "one hour apart on the absolute clock");
  });

  test("clocks going forward: a local time that never occurs is skipped", () => {
    // 2026-03-29: 02:00 CET becomes 03:00 CEST, so there is no 02:30.
    const s = cron("30 2 * * *");
    const before = local(2026, 3, 29, 0, 0);
    const due = nextCronDue(s, before, before + 30 * 3_600_000)!;
    assert.equal(new Date(due).getDate(), 30, "the next 02:30 is the following day");
  });

  test("the parser refuses a cron with no due time before its deadline, naming both", () => {
    const ten = local(2026, 11, 22, 10, 0);
    const r = parseTriggerCommand({ text: `add --cron "0 9 * * *" --for 1h` }, { now: ten });
    assert.ok("usage" in r);
    const usage = (r as { usage: string }).usage;
    assert.ok(usage.includes(`"0 9 * * *"`) && usage.includes("11:00"), usage);
    const ok = parseTriggerCommand({ text: `add --cron "0 9 * * *" --for 24h` }, { now: ten }) as { clock: { kind: string; expr: string; tz: string }; label: string; forMs: number };
    assert.deepEqual(ok.clock, { kind: "cron", expr: "0 9 * * *", tz: "Europe/Amsterdam" });
    assert.equal(ok.label, "cron 0 9 * * *");
    assert.equal(ok.forMs, 86_400_000);
  });
});

describe("due times of any clock", () => {
  test("every: startedAt + n × every, never at once; the latest past due after a sleep", () => {
    const clock = { kind: "every" as const, everyMs: 300_000 };
    assert.equal(nextDue(clock, NOW, NOW, NOW + 3_600_000), NOW + 300_000);
    assert.equal(nextDue(clock, NOW, NOW + 300_000, NOW + 3_600_000), NOW + 600_000);
    assert.equal(nextDue(clock, NOW, NOW + 23 * 60_000, NOW + 3_600_000), NOW + 25 * 60_000);
    assert.equal(latestDue(clock, NOW, NOW + 300_000, NOW + 23 * 60_000, NOW + 3_600_000), NOW + 20 * 60_000);
    assert.equal(nextDue(clock, NOW, NOW + 3_500_000, NOW + 3_600_000), NOW + 3_600_000, "a due time at the deadline counts");
    assert.equal(nextDue(clock, NOW, NOW + 3_600_000, NOW + 3_600_000), null);
  });

  test("at: once", () => {
    const clock = { kind: "at" as const, at: NOW + 60_000 };
    assert.equal(nextDue(clock, NOW, NOW, NOW + 60_000), NOW + 60_000);
    assert.equal(nextDue(clock, NOW, NOW + 60_000, NOW + 60_000), null);
  });
});
