// When a clock source is due: `--at` times, five-field cron schedules in the process's
// local zone, and the due times of `--every`. Pure functions of epoch milliseconds.
//
// Cron is evaluated minute by minute on the absolute clock, each minute read in local
// time. So when clocks go back, a local time that occurs twice matches at both
// instants, and a local time that never occurs is never matched.

import { TRIGGER_LIMITS, type TriggerClock } from "./record.js";
import * as words from "./words.js";

const MINUTE_MS = 60_000;

const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000 };

/** `<integer>s`, `<integer>m` or `<integer>h` in milliseconds; null for anything else. */
export function parseDuration(text: string): number | null {
  const m = /^(\d{1,9})([smh])$/.exec(text);
  if (!m) return null;
  return Number(m[1]) * UNIT_MS[m[2]];
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** `HH:MM:SS`, local. */
export function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** `HH:MM`, local. */
export function clockMinute(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The process's own zone, as `--cron` records it. */
export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// ── --at ──────────────────────────────────────────────────────────────────────

/**
 * The time `--at <text>` names, from `now`:
 * - `HH:MM`: the next time the local clock reads it, strictly after now;
 * - `YYYY-MM-DD HH:MM` or `YYYY-MM-DDTHH:MM`: that local time;
 * - `+<d>`: now plus the duration.
 * Null for anything else. The range (after now, at most 24h ahead) is the caller's.
 */
export function parseAtTime(text: string, now: number): number | null {
  if (text.startsWith("+")) {
    const ms = parseDuration(text.slice(1));
    return ms === null ? null : now + ms;
  }
  const hm = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (hm) {
    const h = Number(hm[1]);
    const m = Number(hm[2]);
    if (h > 23 || m > 59) return null;
    const today = new Date(now);
    const at = new Date(today.getFullYear(), today.getMonth(), today.getDate(), h, m, 0, 0).getTime();
    if (at > now) return at;
    return new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, h, m, 0, 0).getTime();
  }
  const full = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(text);
  if (full) {
    const [y, mo, d, h, m] = full.slice(1).map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || m > 59) return null;
    const date = new Date(y, mo - 1, d, h, m, 0, 0);
    // A day the month does not have (2026-02-30) rolls over; refuse it.
    if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
    return date.getTime();
  }
  return null;
}

// ── cron ──────────────────────────────────────────────────────────────────────

export interface CronSchedule {
  expr: string;
  minutes: readonly boolean[];
  hours: readonly boolean[];
  days: readonly boolean[];
  months: readonly boolean[];
  weekdays: readonly boolean[];
  /** Day of month written starting with `*`: unrestricted, as Vixie cron reads it. */
  dayStar: boolean;
  weekdayStar: boolean;
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  names?: readonly string[];
  /** The value names count from: 1 for months, 0 for days. */
  nameBase?: number;
}

const FIELDS: readonly FieldSpec[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTH_NAMES, nameBase: 1 },
  { name: "day-of-week", min: 0, max: 7, names: DAY_NAMES, nameBase: 0 },
];

function rangeWords(spec: FieldSpec): string {
  const base = `${spec.min}-${spec.max}`;
  if (spec.name === "month") return `${base} or jan-dec`;
  if (spec.name === "day-of-week") return `${base} (0 and 7 are Sunday) or sun-sat`;
  return base;
}

function fieldValue(text: string, spec: FieldSpec): number | null {
  if (/^\d{1,2}$/.test(text)) {
    const n = Number(text);
    return n >= spec.min && n <= spec.max ? n : null;
  }
  if (spec.names) {
    const i = spec.names.indexOf(text.toLowerCase());
    if (i >= 0) return i + (spec.nameBase ?? 0);
  }
  return null;
}

/** The values one field allows, or null when it is malformed. */
function parseField(text: string, spec: FieldSpec): boolean[] | null {
  const allowed = new Array<boolean>(spec.max + 1).fill(false);
  if (text === "") return null;
  for (const item of text.split(",")) {
    const [range, stepText, extra] = item.split("/");
    if (extra !== undefined) return null;
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d{1,2}$/.test(stepText)) return null;
      step = Number(stepText);
      if (step < 1) return null;
    }
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = spec.min;
      hi = spec.max;
    } else if (range.includes("-")) {
      const [a, b, more] = range.split("-");
      if (more !== undefined) return null;
      const av = fieldValue(a, spec);
      const bv = fieldValue(b, spec);
      if (av === null || bv === null || av > bv) return null;
      lo = av;
      hi = bv;
    } else {
      const v = fieldValue(range, spec);
      if (v === null) return null;
      lo = v;
      // `5/15` is `5-max/15`, as Vixie cron reads it.
      hi = stepText !== undefined ? spec.max : v;
    }
    for (let v = lo; v <= hi; v += step) allowed[v] = true;
  }
  return allowed;
}

/** A five-field expression, or the usage error naming what is wrong. */
export function parseCron(expr: string): CronSchedule | { usage: string } {
  const text = expr.trim();
  if (text.startsWith("@")) return { usage: words.usageCronMacro(text.split(/\s+/)[0]) };
  const parts = text.split(/\s+/);
  if (text === "" || parts.length !== 5) return { usage: words.usageCronFields(expr) };
  const fields: boolean[][] = [];
  for (let i = 0; i < 5; i++) {
    const allowed = parseField(parts[i], FIELDS[i]);
    if (!allowed) return { usage: words.usageCronField(FIELDS[i].name, rangeWords(FIELDS[i]), parts[i]) };
    fields.push(allowed);
  }
  const weekdays = fields[4].slice(0, 7);
  if (fields[4][7]) weekdays[0] = true;
  return {
    expr: parts.join(" "),
    minutes: fields[0],
    hours: fields[1],
    days: fields[2],
    months: fields[3],
    weekdays,
    dayStar: parts[2].startsWith("*"),
    weekdayStar: parts[4].startsWith("*"),
  };
}

/** Whether the local minute holding `ms` matches. */
export function cronMatches(schedule: CronSchedule, ms: number): boolean {
  const d = new Date(ms);
  if (!schedule.minutes[d.getMinutes()] || !schedule.hours[d.getHours()] || !schedule.months[d.getMonth() + 1]) return false;
  const day = schedule.days[d.getDate()] === true;
  const weekday = schedule.weekdays[d.getDay()] === true;
  // Both restricted: either one matching is enough (Vixie cron).
  return schedule.dayStar || schedule.weekdayStar ? day && weekday : day || weekday;
}

/** The first matching minute (second 0) strictly after `after` and no later than `until`; null when none. */
export function nextCronDue(schedule: CronSchedule, after: number, until: number): number | null {
  for (let t = Math.floor(after / MINUTE_MS) * MINUTE_MS + MINUTE_MS; t <= until; t += MINUTE_MS) {
    if (cronMatches(schedule, t)) return t;
  }
  return null;
}

// ── Due times of any clock ───────────────────────────────────────────────────

/**
 * The first due time of `clock` strictly after `after`, no later than `until`; null
 * when there is none. `startedAt` anchors `every`.
 */
export function nextDue(clock: TriggerClock, startedAt: number, after: number, until: number): number | null {
  let due: number | null;
  switch (clock.kind) {
    case "at":
      due = clock.at > after ? clock.at : null;
      break;
    case "every": {
      const n = Math.max(1, Math.floor((after - startedAt) / clock.everyMs) + 1);
      due = startedAt + n * clock.everyMs;
      break;
    }
    case "cron": {
      const schedule = parseCron(clock.expr);
      due = "usage" in schedule ? null : nextCronDue(schedule, after, until);
      break;
    }
  }
  return due !== null && due <= until ? due : null;
}

/**
 * The latest due time no later than `now` (and `until`), starting from `firstDue`, which
 * is due: the one a late check fires for when several came due while nothing ran.
 */
export function latestDue(clock: TriggerClock, startedAt: number, firstDue: number, now: number, until: number): number {
  const limit = Math.min(now, until);
  if (clock.kind === "every") {
    const n = Math.floor((limit - startedAt) / clock.everyMs);
    return Math.max(firstDue, startedAt + n * clock.everyMs);
  }
  let due = firstDue;
  for (;;) {
    const next = nextDue(clock, startedAt, due, limit);
    if (next === null) return due;
    due = next;
  }
}

/** `--at` limits: after now and at most 24h ahead. */
export function atInRange(at: number, now: number): boolean {
  return at > now && at <= now + TRIGGER_LIMITS.atMaxAheadMs;
}

/**
 * The due times from `firstDue` (itself due) up to `min(now, until)`: how many there
 * are and the latest. A runner that picks a clock up late fires once for all of them.
 * `count` is 0 when `firstDue` is after that bound.
 */
export function dueTimesBetween(
  clock: TriggerClock,
  startedAt: number,
  firstDue: number,
  now: number,
  until: number,
): { count: number; latest: number } {
  const limit = Math.min(now, until);
  if (firstDue > limit) return { count: 0, latest: firstDue };
  if (clock.kind === "every") {
    const n = Math.floor((limit - firstDue) / clock.everyMs);
    return { count: n + 1, latest: firstDue + n * clock.everyMs };
  }
  let due = firstDue;
  let count = 1;
  for (;;) {
    const next = nextDue(clock, startedAt, due, limit);
    if (next === null) return { count, latest: due };
    due = next;
    count++;
  }
}
