import type { QuotaWindow } from "murmur-sdk-ts";
import { truncateToWidth } from "./tui/index.js";

export type { QuotaWindow } from "murmur-sdk-ts";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 86_400_000;

/**
 * The windows after a report. Each reported window replaces the whole window of
 * the same name, so a field the report leaves out is gone afterwards; windows
 * keep the order their names were first reported in and a new name is appended.
 * Within one report the later of two same-named windows wins. Neither input is
 * mutated.
 */
export function mergeQuotaReport(current: readonly QuotaWindow[], report: readonly QuotaWindow[]): QuotaWindow[] {
  const merged = current.map((w) => ({ ...w }));
  for (const window of report) {
    const at = merged.findIndex((w) => w.name === window.name);
    if (at === -1) merged.push({ ...window });
    else merged[at] = { ...window };
  }
  return merged;
}

/**
 * The short label of a window: its length when it has a positive one (`5h`,
 * `7d`, `90m`), otherwise its name as sent with control characters removed,
 * since the capsule controls that text, or `window` when nothing is left.
 */
export function windowLabel(window: QuotaWindow): string {
  const m = window.windowMinutes;
  if (m !== undefined && Number.isInteger(m) && m > 0) {
    if (m % 1440 === 0) return `${m / 1440}d`;
    if (m % 60 === 0) return `${m / 60}h`;
    return `${m}m`;
  }
  const name = window.name.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  return name === "" ? "window" : name;
}

/** Local midnight of the calendar date `ms` falls on, as a day count independent of daylight saving. */
function localDayNumber(ms: number): number {
  const d = new Date(ms);
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

/**
 * A reset time in local time: `HH:MM` on now's calendar date, `Ddd HH:MM` on
 * one of the six local dates after it, and `D Mmm HH:MM` for anything else,
 * past dates included. Dates are compared as local calendar dates, so a
 * daylight-saving change cannot shift a day.
 */
export function formatResetTime(resetsAtMs: number, now: number): string {
  const d = new Date(resetsAtMs);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const days = localDayNumber(resetsAtMs) - localDayNumber(now);
  if (days === 0) return hhmm;
  if (days >= 1 && days <= 6) return `${WEEKDAYS[d.getDay()]} ${hhmm}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${hhmm}`;
}

function segment(window: QuotaWindow, now: number): string {
  const label = windowLabel(window);
  const pct = window.used !== undefined ? `${Math.round(window.used * 100)}%` : null;
  const resets = window.resetsAtMs !== undefined ? `(resets ${formatResetTime(window.resetsAtMs, now)})` : null;
  if (window.state === "exhausted") {
    return `\x1b[1;31m${[label, "exhausted", resets].filter((p) => p !== null).join(" ")}\x1b[0m`;
  }
  if (window.state === "warning") {
    return `\x1b[1;38;5;214m${["⚠", label, pct, resets].filter((p) => p !== null).join(" ")}\x1b[0m`;
  }
  return `\x1b[2m${[label, pct, resets].filter((p) => p !== null).join(" ")}\x1b[0m`;
}

/**
 * The line drawn above the input, or null when no window was ever reported.
 * One segment per window, in order: dim normally, bold amber behind `⚠` in
 * state `warning`, and bold red reading `exhausted` with its reset in state
 * `exhausted`. A percentage or reset appears only when reported, and a window
 * never reported has no segment. Truncated to `width`.
 */
export function formatQuotaLine(windows: readonly QuotaWindow[], now: number, width: number): string | null {
  if (windows.length === 0) return null;
  const line = "  " + windows.map((w) => segment(w, now)).join("\x1b[2m · \x1b[0m");
  return truncateToWidth(line, width);
}
