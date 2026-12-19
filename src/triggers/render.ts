// How a trigger reads to the person: the strip above the prompt, the blocks that land
// in the transcript, and the `list` and `show` answers. Pure functions of a record.

import { formatResetTime } from "../quotaWindows.js";
import { truncateToWidth, wrapStyled } from "../tui/index.js";
import { clockMinute, clockTime } from "./clock.js";
import { formatDuration } from "./parse.js";
import type { EventRecordOutcome } from "./board.js";
import {
  isLateFire,
  isLive,
  isRepeating,
  lastFire,
  wakeHeld,
  type TriggerEventAction,
  type TriggerHistoryEntry,
  type TriggerRecord,
  type TriggerRunBy,
} from "./record.js";
import * as words from "./words.js";

const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const AMBER = "\x1b[38;5;214m";
const RESET = "\x1b[0m";

/** Rows the strip shows before it sums up the rest. */
const STRIP_MAX_ROWS = 3;

// Bidirectional and zero-width format characters: they reorder or hide text on screen,
// so an approval that let them through would not show what will run.
const HIDDEN_FORMAT = /[​-‏‪-‮⁦-⁩﻿]/g;

/**
 * The exact command, with control characters made visible (`\n`, `\t`, `\xNN`) and
 * bidirectional or zero-width format characters shown as `\uNNNN`. Nothing else changes.
 */
export function visibleCommand(command: string): string {
  return command
    .replace(/[\x00-\x1f\x7f-\x9f]/g, (c) => {
      if (c === "\n") return "\\n";
      if (c === "\t") return "\\t";
      return `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`;
    })
    .replace(HIDDEN_FORMAT, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** A label or output line as one row of plain text: control characters become spaces. */
export function labelLine(text: string): string {
  return oneLine(text);
}

function oneLine(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(HIDDEN_FORMAT, "");
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** `14s`, `3m 20s`, `1h 5m`: how long something took. */
function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m}m` : `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h}h` : `${h}h ${m % 60}m`;
}

/** How late a late fire was (`18m`, `1h 10m`): from the earliest due time it stands for to when it ran; null when it was not late. */
export function fireLateness(entry: Pick<TriggerHistoryEntry, "dueAt" | "ranAt" | "missed" | "firstDueAt">): string | null {
  if (!isLateFire(entry) || entry.ranAt === undefined || entry.dueAt === undefined) return null;
  return elapsed(entry.ranAt - (entry.firstDueAt ?? entry.dueAt));
}

/** The last stretch before a deadline: at most min(10 min, a fifth of the lifetime) left. */
export function nearDeadline(record: TriggerRecord, now: number): boolean {
  if (record.state !== "waiting") return false;
  if (record.source.kind === "clock" && record.source.clock.kind === "at") return false;
  const left = record.lifetime.deadlineAt - now;
  return left > 0 && left <= Math.min(600_000, record.lifetime.forMs / 5);
}

/** `9m`, `1h 5m`, `40s`: time left, rounded down to the minute once it is a minute or more. */
function leftWords(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return m % 60 === 0 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** The one transcript line a trigger in its last stretch gets, once per window. */
export function triggerNearDeadlineLine(record: TriggerRecord, now: number): string {
  return words.nearDeadlineLine(record.id, oneLine(record.label), formatResetTime(record.lifetime.deadlineAt, now), leftWords(record.lifetime.deadlineAt - now));
}

function stripRunBy(runBy: TriggerRunBy | undefined): string | null {
  switch (runBy?.kind) {
    case "daemon":
      return words.STRIP_RUN_BY_DAEMON;
    case "window":
      return words.STRIP_RUN_BY_WINDOW;
    case "paused":
      return words.STRIP_PAUSED;
    case "changed":
      return words.STRIP_CHANGED;
    default:
      return null;
  }
}

function listRunBy(record: TriggerRecord, runBy: TriggerRunBy | undefined): string | null {
  switch (runBy?.kind) {
    case "this-window":
      return words.RUN_BY_THIS_WINDOW;
    case "window":
      return words.runByWindow(runBy.pid, runBy.host);
    case "daemon":
      return words.runByDaemon(runBy.pid, runBy.host);
    case "paused":
      return runBy.scope === "project" ? words.PAUSED_PROJECT : words.PAUSED_SESSION;
    case "changed":
      return words.changedOutside(record.id);
    case "awaiting":
      return words.awaitsInWindow(record.id);
    default:
      return null;
  }
}

function head(record: TriggerRecord): string {
  return `${record.id} ${oneLine(record.label)}`;
}

/** The source in words: `every 5m`, `at 17:00`, `cron 0 9 * * 1-5`; `zone` adds a cron's zone. */
function sourceWords(record: TriggerRecord, now: number, zone = false): string {
  const source = record.source;
  if (source.kind === "command") return words.COMMAND_SOURCE_WORDS;
  if (source.kind === "board") return boardWatchWords(record);
  const clock = source.clock;
  switch (clock.kind) {
    case "every":
      return words.everyWords(formatDuration(clock.everyMs));
    case "at":
      return words.atWords(formatResetTime(clock.at, now));
    case "cron":
      return zone ? words.cronZoneWords(clock.expr, clock.tz) : words.cronWords(clock.expr);
  }
}

/** What a board source waits for: `card 4 reaches Review`, `"pr-merged" on card 3`, `"pr-merged" on any card`. */
function boardWatchWords(record: TriggerRecord): string {
  const source = record.source;
  const condition = record.condition;
  const n = source.kind === "board" ? (source.card?.number ?? null) : null;
  if (condition.kind === "reaches-stage") return words.reachesLabel(n ?? 0, condition.stage);
  if (condition.kind === "event-recorded") return words.onEventLabel(condition.name, n);
  return words.COMMAND_SOURCE_WORDS;
}

/** What a fire was, as the wake message's last line says it. */
export function fireEventWords(record: TriggerRecord): string {
  const source = record.source;
  if (source.kind === "board") return lastFire(record)?.detail ?? boardWatchWords(record);
  if (source.kind === "command") {
    return words.wakeEventCommand(record.checks, source.command, record.lastOutput === null ? null : oneLine(record.lastOutput));
  }
  const clock = source.clock;
  switch (clock.kind) {
    case "every":
      return words.wakeEventEvery(record.fires, formatDuration(clock.everyMs));
    case "cron":
      return words.wakeEventCron(record.fires, clock.expr);
    case "at":
      return words.wakeEventAt(clockMinute(clock.at));
  }
}

function wakeWords(record: TriggerRecord): string | null {
  if (record.action.kind === "transit-event") return words.recordsWords(record.action.name, record.action.card.number);
  if (record.action.kind !== "wake") return null;
  if (record.source.kind === "command") return words.WAKES_ONCE;
  return isRepeating(record) ? words.WAKES_EACH_FIRE : words.WAKES;
}

/** What a person's add answers after the id and label: the strip's row, without counts. */
export function addedDetails(record: TriggerRecord, now: number): string {
  if (record.source.kind === "command" || record.source.kind === "board") {
    const wake = wakeWords(record);
    return [`every ${formatDuration(record.source.everyMs)}`, `ends ${formatResetTime(record.lifetime.deadlineAt, now)}`, ...(wake ? [wake] : [])].join(" · ");
  }
  const parts: string[] = [];
  const source = sourceWords(record, now);
  if (oneLine(record.label) !== source) parts.push(source);
  if (isRepeating(record)) {
    if (record.nextDueAt !== null) parts.push(words.nextWords(formatResetTime(record.nextDueAt, now)));
    parts.push(words.endsWords(formatResetTime(record.lifetime.deadlineAt, now)));
  }
  const wake = wakeWords(record);
  if (wake) parts.push(wake);
  return parts.join(" · ");
}

/** `head · summary`, or `head` alone when there is nothing to add. */
function withSummary(head: string, summary: string): string {
  return summary === "" ? head : `${head} · ${summary}`;
}

/** A clock's source in words, unless the label (the default one) already says it. */
function sourceUnlessLabel(record: TriggerRecord, now: number): string | null {
  const source = sourceWords(record, now);
  return oneLine(record.label) === source ? null : source;
}

function waitingSummary(record: TriggerRecord, now: number, list = false): string {
  const parts: string[] = [];
  if (record.source.kind === "board") {
    parts.push(
      `every ${formatDuration(record.source.everyMs)}`,
      `ends ${formatResetTime(record.lifetime.deadlineAt, now)}`,
      plural(record.checks, "check", "checks"),
    );
    if (record.lastOutput !== null) parts.push(oneLine(record.lastOutput));
  } else if (record.source.kind === "command") {
    parts.push(
      `every ${formatDuration(record.source.everyMs)}`,
      `ends ${formatResetTime(record.lifetime.deadlineAt, now)}`,
      plural(record.checks, "check", "checks"),
    );
    if (record.lastExit !== null) parts.push(`last exit ${record.lastExit}`);
  } else {
    const source = sourceUnlessLabel(record, now);
    if (source !== null) parts.push(source);
    const repeating = isRepeating(record);
    if (repeating && record.nextDueAt !== null) parts.push(words.nextWords(formatResetTime(record.nextDueAt, now)));
    if (repeating) parts.push(words.endsWords(formatResetTime(record.lifetime.deadlineAt, now)), words.firesWords(record.fires));
  }
  if (record.action.kind === "transit-event") {
    parts.push(list ? words.recordsWords(record.action.name, record.action.card.number) : words.recordsStrip(record.action.name));
  } else {
    const wake = wakeWords(record);
    if (wake) parts.push(list ? words.WAKES_LIST : wake);
  }
  if (wakeHeld(record)) parts.push(words.WAKE_HELD_STRIP);
  return parts.join(" · ");
}

/**
 * One dim row per live trigger, at most three, then a count of the rest; [] with none
 * live. `status` (a window over a work folder) adds who runs a row when it is not this
 * window, and a row in its last stretch turns amber and says how to renew it.
 */
export function triggerStripLines(records: readonly TriggerRecord[], now: number, width: number, status?: ReadonlyMap<string, TriggerRunBy>): string[] {
  const live = records.filter(isLive);
  if (live.length === 0) return [];
  const rows = live.slice(0, STRIP_MAX_ROWS).map((record) => {
    if (record.state === "awaiting-approval") {
      return `${AMBER}${truncateToWidth(`  ⧖ ${head(record)} · ${words.awaitingApprovalStrip(record.id)}`, width)}${RESET}`;
    }
    let row = withSummary(head(record), waitingSummary(record, now));
    const runBy = stripRunBy(status?.get(record.id));
    if (runBy) row = `${row} · ${runBy}`;
    if (status && nearDeadline(record, now)) {
      return `${AMBER}${truncateToWidth(`  ⧖ ${row} · ${words.renewHint(record.id)}`, width)}${RESET}`;
    }
    return `${DIM}${truncateToWidth(`  ⧖ ${row}`, width)}${RESET}`;
  });
  if (live.length > STRIP_MAX_ROWS) {
    rows.push(`${DIM}${truncateToWidth(`  ${words.moreLiveStrip(live.length - STRIP_MAX_ROWS)}`, width)}${RESET}`);
  }
  return rows;
}

function dueRan(entry: TriggerHistoryEntry | null): string | null {
  if (!entry || entry.dueAt === undefined || entry.ranAt === undefined) return null;
  return words.dueRanLine(clockTime(entry.dueAt), clockTime(entry.ranAt));
}

/**
 * The block a fire of a trigger that tells the person commits: a bold title, then what
 * fired, then when it was due and ran, and how late a late fire was. A trigger that
 * wakes the capsule commits none: its wake row (or the held, answered or undelivered
 * line) is the visible event. `entry` is the fire to show; the newest by default.
 */
export function triggerFiredBlock(record: TriggerRecord, width: number, entry?: TriggerHistoryEntry, outcome?: EventRecordOutcome): string[] {
  const fire = entry ?? lastFire(record);
  const rows = wrapStyled(`● ${words.FIRED_TITLE} · ${head(record)}`, width, BOLD, "  ");
  if (record.source.kind === "board") {
    if (fire?.detail) rows.push(...wrapStyled(oneLine(fire.detail), width, DIM, "    "));
  } else if (record.source.kind === "command") {
    const since = record.endedAt !== null && record.startedAt !== null ? record.endedAt - record.startedAt : 0;
    rows.push(...wrapStyled(`check ${record.checks} exited ${record.lastExit ?? 0} · ${elapsed(since)} after it started`, width, DIM, "    "));
    if (record.lastOutput) rows.push(...wrapStyled(`last output: ${oneLine(record.lastOutput)}`, width, DIM, "    "));
  } else {
    rows.push(...wrapStyled(fireEventWords(record), width, DIM, "    "));
  }
  const times = dueRan(fire);
  if (times) rows.push(...wrapStyled(times, width, DIM, "    "));
  const late = fire ? fireLateness(fire) : null;
  if (late && fire) rows.push(...wrapStyled(words.lateFireLine(late, fire.missed ?? 1), width, DIM, "    "));
  if (record.action.kind === "transit-event") rows.push(...eventRows(record, record.action, width, fire, outcome));
  return rows;
}

/** The entry that says what became of a fire's event: the first event entry after `fire`. */
function eventEntryOf(record: TriggerRecord, fire: TriggerHistoryEntry | null): TriggerHistoryEntry | null {
  const h = record.history;
  const from = fire ? h.indexOf(fire) : -1;
  for (let i = from < 0 ? 0 : from + 1; i < h.length; i++) {
    if (h[i].event === "event-recorded" || h[i].event === "event-not-recorded") return h[i];
    if (h[i].event === "fired" && from >= 0) break;
  }
  return null;
}

/**
 * What a fire's event came to: the event command's own lines, verbatim; or, rebuilt from
 * the history of a fire another runner wrote, its first line. A failed record is in
 * warning colour, with the command that records it by hand.
 */
function eventRows(record: TriggerRecord, action: TriggerEventAction, width: number, fire: TriggerHistoryEntry | null, outcome?: EventRecordOutcome): string[] {
  let result: EventRecordOutcome | null = outcome ?? null;
  if (!result) {
    const entry = eventEntryOf(record, fire);
    if (entry?.event === "event-recorded") {
      const eventId = (entry.detail ?? "").split(" ")[0];
      result = { ok: true, eventId, lines: [words.recordedLine(action.name, action.card.number, eventId)] };
    } else if (entry?.event === "event-not-recorded") {
      result = { ok: false, message: entry.detail ?? "" };
    }
  }
  if (!result) return [];
  if (result.ok) return result.lines.flatMap((l) => wrapStyled(oneLine(l), width, "", "    "));
  return [
    ...wrapStyled(words.nothingRecorded(oneLine(result.message)), width, AMBER, "    "),
    ...wrapStyled(words.recordByHand(words.byHandEventCommand(action.name, action.card.number, action.project)), width, AMBER, "    "),
  ];
}

/** The one dim line a board source's reading that differs from the last one gets. */
export function triggerReadingChangeLine(record: TriggerRecord, change: string): string {
  return `${head(record)}: ${oneLine(change)}`;
}

/** The notice a deadline commits: a clock that fired says how often; otherwise, that nothing fired. */
export function triggerExpiredBlock(record: TriggerRecord, width: number): string[] {
  if (record.source.kind === "clock" && record.fires > 0) {
    return wrapStyled(`◇ ${words.REACHED_DEADLINE_TITLE} · ${head(record)} · ${words.firedTimes(record.fires)}`, width, BOLD, "  ");
  }
  const rows = wrapStyled(`◇ ${words.EXPIRED_TITLE} · ${head(record)}`, width, BOLD, "  ");
  if (record.source.kind === "clock") {
    rows.push(...wrapStyled(words.neverFired(sourceWords(record, record.endedAt ?? record.createdAt)), width, DIM, "    "));
    const why = [...record.history].reverse().find((h) => h.event === "expired")?.detail;
    if (why) rows.push(...wrapStyled(why, width, DIM, "    "));
    return rows;
  }
  const parts = [plural(record.checks, "check", "checks")];
  if (record.lastExit !== null) parts.push(`last exit ${record.lastExit}`);
  if (record.lastOutput) parts.push(`last output: ${oneLine(record.lastOutput)}`);
  rows.push(...wrapStyled(parts.join(" · "), width, DIM, "    "));
  const why = [...record.history].reverse().find((h) => h.event === "expired")?.detail;
  if (why) rows.push(...wrapStyled(why, width, DIM, "    "));
  return rows;
}

/** The one line a check whose exit differs from the previous check's gets. */
export function triggerChangeLine(record: TriggerRecord, previousExit: number): string {
  const line = `${head(record)}: check ${record.checks} exited ${record.lastExit} (check ${record.checks - 1} exited ${previousExit})`;
  return record.lastOutput ? `${line} · ${oneLine(record.lastOutput)}` : line;
}

function costLine(record: TriggerRecord): string {
  if (record.action.kind !== "wake") return words.TELLS_PERSON;
  return isRepeating(record) ? words.WAKE_COST_REPEATING : words.WAKE_COST_ONCE;
}

/** A transit-event action's effect, as the preset said it at add, for the person who approves it. */
function approvalEffect(action: TriggerEventAction): string[] {
  const lines: string[] = [];
  if (action.confirms) lines.push(words.approvalEffectConfirms(action.card.number, action.confirms.stage, action.confirms.to));
  if (action.raises) lines.push(words.approvalEffectRaises(action.name, action.card.number));
  if (lines.length === 0) lines.push(words.approvalEffectNothing(action.name));
  return lines;
}

/** The approval lines of a transit-event action: which event on which card of which board, the by-hand command, and its effect. */
function approvalEventLines(action: TriggerEventAction): string[] {
  const by = words.byHandEventCommand(action.name, action.card.number, action.project);
  return [`event:   ${words.recordsWords(action.name, action.card.number)} · ${oneLine(action.card.title)}, as you: ${by}`, ...approvalEffect(action)];
}

/** The warning a request from the work folder raises. */
export function triggerApprovalWarning(record: TriggerRecord): { title: string; detail: string } {
  const wake = record.action.kind === "wake" ? [`wake:    ${visibleCommand(record.action.prompt)}`, costLine(record)] : [];
  const event = record.action.kind === "transit-event" ? approvalEventLines(record.action) : [];
  const actionLines = event.length > 0 ? event : wake;
  const lifetime = formatDuration(record.lifetime.forMs);
  const title = (otherwise: string) => (record.action.kind === "transit-event" ? words.approvalEventTitle(record.id) : otherwise);
  if (record.source.kind === "board") {
    return {
      title: title(words.approvalBoardTitle(record.id)),
      detail: [
        `source:  ${boardWatchWords(record)} on the board at ${record.source.project} · checks every ${formatDuration(record.source.everyMs)}`,
        ...(actionLines.length > 0 ? actionLines : [costLine(record)]),
        `lasts ${lifetime} from approval; unanswered, it lapses after ${lifetime}`,
        words.APPROVAL_BOARD_WHERE,
        words.approvalAnswers(record.id),
      ].join("\n"),
    };
  }
  if (record.source.kind === "clock") {
    const clock = record.source.clock;
    const now = record.createdAt;
    const lasts = clock.kind === "at"
      ? `due ${formatResetTime(clock.at, now)}; unanswered by then, it lapses`
      : `lasts ${lifetime} from approval; unanswered, it lapses after ${lifetime}`;
    return {
      title: title(words.approvalClockTitle(record.id)),
      detail: [
        `source:  ${sourceWords(record, now, true)}`,
        ...(actionLines.length > 0 ? actionLines : [costLine(record)]),
        lasts,
        words.APPROVAL_CLOCK_WHERE,
        words.approvalAnswers(record.id),
      ].join("\n"),
    };
  }
  return {
    title: title(words.approvalTitle(record.id)),
    detail: [
      `command: ${visibleCommand(record.source.command)}`,
      `folder:  ${record.source.cwd}`,
      `checks every ${formatDuration(record.source.everyMs)} for ${lifetime} from approval; unanswered, it lapses after ${lifetime}`,
      ...actionLines,
      words.APPROVAL_WHERE,
      words.APPROVAL_NOTHING_YET,
      words.approvalAnswers(record.id),
    ].join("\n"),
  };
}

/** The block a waiting record whose seal does not verify raises: what it would run, and how to approve it again. */
export function triggerChangedWarning(record: TriggerRecord): { title: string; detail: string } {
  const request = triggerApprovalWarning(record);
  return { title: words.changedTitle(record.id), detail: request.detail };
}

function listLine(record: TriggerRecord, now: number): string {
  let summary: string;
  if (record.state === "waiting") summary = waitingSummary(record, now, true);
  else if (record.state === "awaiting-approval") {
    const source = record.source.kind === "clock" ? sourceUnlessLabel(record, now) : null;
    summary = source !== null ? `${source} · ${words.awaitingApprovalStrip(record.id)}` : words.awaitingApprovalStrip(record.id);
  } else {
    const parts = [`${record.state} ${record.endedAt !== null ? formatResetTime(record.endedAt, now) : ""}`.trim()];
    if (record.source.kind === "board") {
      parts.push(plural(record.checks, "check", "checks"));
    } else if (record.source.kind === "command") {
      parts.push(plural(record.checks, "check", "checks"));
      if (record.lastExit !== null) parts.push(`last exit ${record.lastExit}`);
    } else {
      const source = sourceUnlessLabel(record, now);
      if (source !== null) parts.unshift(source);
      parts.push(words.firesWords(record.fires));
    }
    if (record.action.kind === "wake") parts.push(words.WAKES_LIST);
    if (record.action.kind === "transit-event") parts.push(words.recordsWords(record.action.name, record.action.card.number));
    summary = parts.join(" · ");
  }
  return `${record.id}  ${record.state}  ${withSummary(oneLine(record.label), summary)}`;
}

interface TriggerListOptions {
  /** Who runs each trigger (a work folder's): adds `· <scope> · <run by>` to each line. */
  status?: ReadonlyMap<string, TriggerRunBy>;
  /** Files that could not be read: one line each, after the rest. */
  unreadable?: readonly { id: string; reason: string }[];
  /** What to say for none. */
  none?: string;
}

/** Live first in the order added, then ended, newest first; one line each, then the unreadable files. */
export function triggerListLines(records: readonly TriggerRecord[], now: number, options: TriggerListOptions = {}): string[] {
  const unreadable = (options.unreadable ?? []).map((u) => words.unreadableLine(u.id, oneLine(u.reason)));
  if (records.length === 0 && unreadable.length === 0) return [options.none ?? words.NO_TRIGGERS];
  const live = records.filter(isLive);
  const ended = records.filter((r) => !isLive(r)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0) || b.createdAt - a.createdAt);
  const status = options.status;
  const lines = [...live, ...ended].map((r) => {
    if (!status) return listLine(r, now);
    const runBy = listRunBy(r, status.get(r.id));
    const base = r.state === "awaiting-approval" ? awaitingListLine(r, now) : listLine(r, now);
    return [base, r.scope, ...(runBy ? [runBy] : [])].join(" · ");
  });
  return [...lines, ...unreadable];
}

/** A request's line where the run-by part says how to approve it. */
function awaitingListLine(record: TriggerRecord, now: number): string {
  const source = record.source.kind === "clock" ? sourceUnlessLabel(record, now) : null;
  return `${record.id}  ${record.state}  ${withSummary(oneLine(record.label), source ?? "")}`;
}

function historyLine(record: TriggerRecord, entry: TriggerHistoryEntry, now: number): string {
  const at = `${formatResetTime(entry.at, now)} +${elapsed(entry.at - record.createdAt)}`;
  if (entry.event === "fired" && entry.dueAt !== undefined && entry.ranAt !== undefined) {
    const lateMs = entry.ranAt - entry.dueAt;
    const lateness = fireLateness(entry);
    const late = lateness !== null
      ? ` ${words.lateShowWords(lateness, entry.missed ?? 1)}`
      : lateMs >= 1000 ? ` ${words.lateWords(elapsed(lateMs))}` : "";
    return `  ${at}  fired  ${words.dueRanLine(clockTime(entry.dueAt), clockTime(entry.ranAt))}${late}${entry.detail ? ` · ${entry.detail}` : ""}`;
  }
  if (entry.event === "woke" || entry.event.startsWith("wake-") || entry.event.startsWith("event-")) {
    return `  ${at}  ${entry.event}${entry.detail ? `  ${oneLine(entry.detail)}` : ""}`;
  }
  return `  ${at}  ${entry.event}${entry.detail ? ` · ${entry.detail}` : ""}`;
}

/** The whole record, its history with times included. */
export function triggerShowLines(record: TriggerRecord, now: number): string[] {
  const deadline = record.state === "awaiting-approval"
    ? `deadline:    ${formatDuration(record.lifetime.forMs)} from approval (unanswered, it lapses ${formatResetTime(record.lifetime.deadlineAt, now)})`
    : `deadline:    ${formatResetTime(record.lifetime.deadlineAt, now)} (for ${formatDuration(record.lifetime.forMs)})`;
  const lines = [`${record.id} · ${oneLine(record.label)}`];
  if (record.source.kind === "board") {
    const card = record.source.card ? ` · card ${record.source.card.number}` : "";
    lines.push(
      `source:      board ${record.source.project}${card} · every ${formatDuration(record.source.everyMs)}`,
      `waits for:   ${boardWaitsFor(record)}`,
      `origin:      ${record.origin}`,
      `scope:       ${record.scope}`,
    );
  } else if (record.source.kind === "command") {
    lines.push(
      `command:     ${visibleCommand(record.source.command)}`,
      `folder:      ${record.source.cwd}`,
      `origin:      ${record.origin}`,
      `scope:       ${record.scope}`,
      `every:       ${formatDuration(record.source.everyMs)}`,
    );
  } else {
    lines.push(`source:      ${sourceWords(record, now, true)}`, `origin:      ${record.origin}`, `scope:       ${record.scope}`);
  }
  if (record.action.kind === "wake") lines.push(`wake:        ${visibleCommand(record.action.prompt)}`, `             ${costLine(record)}`);
  if (record.action.kind === "transit-event") lines.push(`action:      ${showActionWords(record.action)}`);
  lines.push(deadline, `state:       ${record.state}`);
  if (record.source.kind === "board") {
    lines.push(`checks:      ${record.checks}`, `last reading: ${record.lastOutput !== null ? oneLine(record.lastOutput) : "none"}`);
  } else if (record.source.kind === "command") {
    lines.push(
      `checks:      ${record.checks}`,
      `last exit:   ${record.lastExit ?? "none"}`,
      `last output: ${record.lastOutput !== null ? oneLine(record.lastOutput) : "none"}`,
    );
  }
  lines.push(`fires:       ${record.fires}`);
  if (record.source.kind === "clock") lines.push(`next:        ${record.nextDueAt !== null ? formatResetTime(record.nextDueAt, now) : "none"}`);
  lines.push(`history:`);
  for (const entry of record.history) lines.push(historyLine(record, entry, now));
  return lines;
}

/** `card 4 to reach Review`, `"pr-merged" on card 3`, `"pr-merged" on any card`: what `show` says a board source waits for. */
function boardWaitsFor(record: TriggerRecord): string {
  const condition = record.condition;
  if (condition.kind === "reaches-stage" && record.source.kind === "board" && record.source.card) {
    return `card ${record.source.card.number} to reach ${condition.stage}`;
  }
  return boardWatchWords(record);
}

/** `records "pr-merged" on card 3 · can confirm Test → Done`, as `show` says a transit-event action. */
function showActionWords(action: TriggerEventAction): string {
  const parts = [words.recordsWords(action.name, action.card.number)];
  if (action.confirms) parts.push(`can confirm ${action.confirms.stage} → ${action.confirms.to ?? "its end"}`);
  if (action.raises) parts.push("raises a person");
  return parts.join(" · ");
}
