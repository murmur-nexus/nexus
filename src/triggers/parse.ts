// One parser for the window's `/<word> …` text and the shell's `nexus <word> …`
// arguments. It enforces the defaults and limits in TRIGGER_LIMITS; the runner takes
// any positive values it is given.

import { atInRange, clockMinute, localZone, nextDue, parseAtTime, parseCron, parseDuration } from "./clock.js";
import { formatResetTime } from "../quotaWindows.js";
// A dependency-free module of constants: the name rule `nexus transit event` holds a name to.
import { DOMAIN_EVENT_NAME } from "../transit/board/events.js";
import { TRIGGER_LIMITS, type TriggerClock, type TriggerScope } from "./record.js";
import * as words from "./words.js";

/**
 * The board part of an add, as typed: present when `--transit-event` or a board source
 * was given. Nothing here was checked against a board; the add resolves it first.
 */
interface TriggerAddBoard {
  /** `--project`; null: the work folder. */
  project: string | null;
  /** `--card`: the card a board source watches, and the default card of the event. */
  card: string | null;
  /** `--transit-event <name>`, and the card it is recorded on: `--event-card`, else `--card`. */
  event: { name: string; card: string } | null;
}

/** What a board source waits for. */
type TriggerBoardWatch = { kind: "reaches-stage"; stage: string } | { kind: "event-recorded"; name: string };

/**
 * `add` with a command source (`-- <command>` or `--until`), as 66ebf485 built it. `wake`
 * is present only when `--wake` was given.
 */
interface TriggerAddCommandSource {
  kind: "add";
  label: string;
  command: string;
  everyMs: number;
  forMs: number;
  wake?: string;
  /** Present only when `--scope` was given. */
  scope?: TriggerScope;
  /** Present only with `--transit-event`. */
  board?: TriggerAddBoard;
  clock?: undefined;
  watch?: undefined;
}

/**
 * `add` with a board source: `--card <card> --reaches <stage>`, or `[--card <card>]
 * --on-event <name>`. `label` null: the default label, made once the card's number is
 * known.
 */
interface TriggerAddBoardSource {
  kind: "add";
  label: string | null;
  watch: TriggerBoardWatch;
  everyMs: number;
  forMs: number;
  board: TriggerAddBoard;
  wake?: string;
  scope?: TriggerScope;
  command?: undefined;
  clock?: undefined;
}

/**
 * `add` with a clock source: `--at`, `--cron`, or `--every` with no command. For `at`,
 * `forMs` is the time from the parse's `now` to the due time.
 */
interface TriggerAddClockSource {
  kind: "add";
  label: string;
  clock: TriggerClock;
  forMs: number;
  wake?: string;
  scope?: TriggerScope;
  board?: TriggerAddBoard;
  command?: undefined;
  everyMs?: undefined;
  watch?: undefined;
}

export type TriggerAddCommand = TriggerAddCommandSource | TriggerAddClockSource | TriggerAddBoardSource;

interface TriggerParseOptions {
  /** What `--at` counts from and `--cron` is checked against; the wall clock by default. */
  now?: number;
}

type TriggerCommand =
  | TriggerAddCommand
  | { kind: "list" }
  | { kind: "cancel"; id: string; yes: boolean }
  /** `forMs` null: the trigger's own lifetime again. */
  | { kind: "renew"; id: string; forMs: number | null }
  | { kind: "show" | "approve" | "refuse"; id: string };

/**
 * What the parser refuses. `showUsage` is true for the four kinds that carry a usage
 * block (an unknown subcommand, an unknown option, an option missing its value, an extra
 * word); whoever takes the command appends the usage of the place it was typed in.
 * `usage` itself never holds a usage block.
 */
export interface TriggerUsageError {
  usage: string;
  showUsage: boolean;
}

export type TriggerParseInput = { text: string } | { argv: readonly string[] };

const EVERY_LIMITS = TRIGGER_LIMITS.everyMs;
const FOR_LIMITS = TRIGGER_LIMITS.forMs;

/** The largest whole unit: `5s`, `30m`, `2h`; `90s` stays seconds. Below a second, `ms`. */
export function formatDuration(ms: number): string {
  if (ms > 0 && ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms > 0 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${Math.round(ms)}ms`;
}

interface Split {
  /** The words before the separator, quotes removed. */
  words: string[];
  /** The command after the separator, or null when there is none. */
  command: string | null;
}

/**
 * Splits window text into words, honouring `"…"` and `'…'`, up to the first unquoted
 * standalone `--`. Everything after `-- ` is the command, verbatim.
 */
function splitText(text: string): Split | TriggerUsageError {
  const out: string[] = [];
  let i = 0;
  const n = text.length;
  const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r";
  while (i < n) {
    while (i < n && isSpace(text[i])) i++;
    if (i >= n) break;
    // A standalone `--` ends the options; the command starts after one space.
    if (text[i] === "-" && text[i + 1] === "-" && (i + 2 === n || isSpace(text[i + 2]))) {
      return { words: out, command: i + 2 >= n ? "" : text.slice(i + 3) };
    }
    let word = "";
    while (i < n && !isSpace(text[i])) {
      const c = text[i];
      if (c === `"` || c === `'`) {
        const close = text.indexOf(c, i + 1);
        if (close < 0) return refuse(words.USAGE_UNCLOSED_QUOTE);
        word += text.slice(i + 1, close);
        i = close + 1;
      } else {
        word += c;
        i++;
      }
    }
    out.push(word);
  }
  return { words: out, command: null };
}

function splitArgv(argv: readonly string[]): Split {
  const at = argv.indexOf("--");
  if (at < 0) return { words: [...argv], command: null };
  return { words: argv.slice(0, at), command: argv.slice(at + 1).join(" ") };
}

function refuse(usage: string): TriggerUsageError {
  return { usage, showUsage: false };
}

function refuseWithUsage(usage: string): TriggerUsageError {
  return { usage, showUsage: true };
}

function defaultLabel(command: string): string {
  const chars = TRIGGER_LIMITS.labelDefaultChars;
  return [...command.replace(/\s+/g, " ").trim()].slice(0, chars).join("");
}

function durationOption(option: string, value: string, limits: { min: number; max: number }): number | TriggerUsageError {
  const ms = parseDuration(value);
  if (ms === null || ms < limits.min || ms > limits.max) {
    return refuse(words.usageDuration(option, formatDuration(limits.min), formatDuration(limits.max), value));
  }
  return ms;
}

export function parseTriggerCommand(input: TriggerParseInput, options: TriggerParseOptions = {}): TriggerCommand | TriggerUsageError {
  const split = "text" in input ? splitText(input.text) : splitArgv(input.argv);
  if ("usage" in split) return split;
  const [sub, ...rest] = split.words;

  if (sub === undefined && split.command === null) return { kind: "list" };
  if (sub === undefined) return refuseWithUsage(words.usageUnknownSubcommand("--"));

  if (sub === "list") {
    if (rest.length > 0) return refuseWithUsage(words.usageExtra(sub, rest[0]));
    if (split.command !== null) return refuseWithUsage(words.usageExtra(sub, "--"));
    return { kind: "list" };
  }
  if (sub === "cancel") {
    // `--yes` may stand before or after the id, once.
    const yesAt = rest.indexOf("--yes");
    const yes = yesAt >= 0;
    const others = yes ? [...rest.slice(0, yesAt), ...rest.slice(yesAt + 1)] : rest;
    if (others.length === 0 || others[0] === "") return refuse(words.usageNeedsId(sub));
    if (others.length > 1) return refuseWithUsage(words.usageExtra(sub, others[1]));
    if (split.command !== null) return refuseWithUsage(words.usageExtra(sub, "--"));
    return { kind: "cancel", id: others[0], yes };
  }
  if (sub === "renew") {
    let forMs: number | null = null;
    const ids: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const word = rest[i];
      if (word === "--for" || word.startsWith("--for=")) {
        const value = word === "--for" ? rest[++i] : word.slice("--for=".length);
        if (value === undefined) return refuseWithUsage(words.usageMissingValue("--for"));
        const ms = parseDuration(value);
        if (ms === null || ms < 1_000) return refuse(words.usageDuration("--for", "1s", "24h", value));
        forMs = ms;
      } else if (word.startsWith("--")) {
        return refuseWithUsage(words.usageUnknownOption(word));
      } else {
        ids.push(word);
      }
    }
    if (ids.length === 0 || ids[0] === "") return refuse(words.usageNeedsId(sub));
    if (ids.length > 1) return refuseWithUsage(words.usageExtra(sub, ids[1]));
    if (split.command !== null) return refuseWithUsage(words.usageExtra(sub, "--"));
    return { kind: "renew", id: ids[0], forMs };
  }
  if (sub === "show" || sub === "approve" || sub === "refuse") {
    if (rest.length === 0 || rest[0] === "") return refuse(words.usageNeedsId(sub));
    if (rest.length > 1) return refuseWithUsage(words.usageExtra(sub, rest[1]));
    if (split.command !== null) return refuseWithUsage(words.usageExtra(sub, "--"));
    return { kind: sub, id: rest[0] };
  }
  if (sub !== "add") return refuseWithUsage(words.usageUnknownSubcommand(sub));

  return parseAdd(rest, split.command, options.now ?? Date.now());
}

/** Every option `add` takes; each takes a value, as `--opt value` or `--opt=value`. */
export const ADD_OPTIONS: ReadonlySet<string> = new Set([
  "--every", "--for", "--label", "--until", "--at", "--cron", "--wake", "--scope",
  "--reaches", "--on-event", "--card", "--project", "--transit-event", "--event-card",
]);

function parseAdd(rest: readonly string[], separated: string | null, now: number): TriggerAddCommand | TriggerUsageError {
  let everyText: string | null = null;
  let forText: string | null = null;
  let label: string | null = null;
  let at: string | null = null;
  let cron: string | null = null;
  let wake: string | null = null;
  let scope: TriggerScope | null = null;
  let reaches: string | null = null;
  let onEvent: string | null = null;
  let card: string | null = null;
  let project: string | null = null;
  let transitEvent: string | null = null;
  let eventCard: string | null = null;
  // `--until <command>` is the other way to give the command; one of the two, once.
  let until: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    const eq = word.startsWith("--") ? word.indexOf("=") : -1;
    const option = eq > 0 ? word.slice(0, eq) : word;
    if (!ADD_OPTIONS.has(option)) {
      // A bare word before any `--` is most likely the command itself.
      if (separated === null && until === null && !word.startsWith("-")) return refuse(words.USAGE_NO_SEPARATOR);
      return refuseWithUsage(words.usageUnknownOption(word));
    }
    let value: string;
    if (eq > 0) value = word.slice(eq + 1);
    else {
      if (i + 1 >= rest.length) return refuseWithUsage(words.usageMissingValue(option));
      value = rest[++i];
    }
    switch (option) {
      case "--until":
        if (until !== null || separated !== null) return refuse(words.USAGE_COMMAND_TWICE);
        until = value;
        break;
      case "--label":
        if (value.trim() === "") return refuse(words.USAGE_LABEL_EMPTY);
        if ([...value].length > TRIGGER_LIMITS.labelMaxChars) return refuse(words.usageLabelTooLong(TRIGGER_LIMITS.labelMaxChars));
        label = value;
        break;
      case "--wake": {
        if (value.trim() === "") return refuse(words.USAGE_WAKE_EMPTY);
        if (value.includes("\0")) return refuse(words.USAGE_WAKE_NUL);
        const max = TRIGGER_LIMITS.wakePromptMaxBytes;
        if (Buffer.byteLength(value, "utf8") > max) return refuse(words.usageWakeTooLong(max));
        wake = value;
        break;
      }
      case "--scope":
        if (value !== "project" && value !== "session") return refuse(words.usageScope(value));
        scope = value;
        break;
      case "--at":
        at = value;
        break;
      case "--cron":
        cron = value;
        break;
      case "--every":
        everyText = value;
        break;
      case "--for":
        forText = value;
        break;
      case "--reaches":
      case "--card":
      case "--project":
      case "--event-card":
        if (value.trim() === "") return refuse(words.usageEmpty(option));
        if (option === "--reaches") reaches = value;
        else if (option === "--card") card = value;
        else if (option === "--project") project = value;
        else eventCard = value;
        break;
      case "--on-event":
      case "--transit-event":
        if (!DOMAIN_EVENT_NAME.test(value)) return refuse(words.usageEventName(value));
        if (option === "--on-event") onEvent = value;
        else transitEvent = value;
        break;
    }
  }

  const command = until ?? separated;
  const withWake = { ...(wake === null ? {} : { wake }), ...(scope === null ? {} : { scope }) };

  // The board part: a source that reads a board, and an action that records an event on one.
  const boardSource = reaches !== null ? "--reaches" : onEvent !== null ? "--on-event" : null;
  if (reaches !== null && onEvent !== null) return refuse(words.usageTwoSources("--reaches", "--on-event"));
  if (boardSource !== null) {
    if (until !== null) return refuse(words.usageTwoSources(boardSource, "--until"));
    if (separated !== null) return refuse(words.usageTwoSources(boardSource, "-- <command>"));
    if (at !== null) return refuse(words.usageTwoSources(boardSource, "--at"));
    if (cron !== null) return refuse(words.usageTwoSources(boardSource, "--cron"));
  }
  if (reaches !== null && card === null) return refuse(words.USAGE_REACHES_NO_CARD);
  if (wake !== null && transitEvent !== null) return refuse(words.USAGE_TWO_ACTIONS);
  if (eventCard !== null && transitEvent === null) return refuse(words.USAGE_EVENT_CARD_ALONE);
  if (transitEvent !== null && eventCard === null && card === null) return refuse(words.USAGE_EVENT_NO_CARD);
  if (card !== null && boardSource === null && transitEvent === null) return refuse(words.USAGE_CARD_ALONE);
  if (project !== null && boardSource === null && transitEvent === null) return refuse(words.USAGE_PROJECT_ALONE);
  const board: TriggerAddBoard | null =
    boardSource === null && transitEvent === null
      ? null
      : { project, card, event: transitEvent === null ? null : { name: transitEvent, card: (eventCard ?? card)! } };
  const withBoard = board === null ? withWake : { ...withWake, board };

  if (boardSource !== null) {
    const limits = TRIGGER_LIMITS.boardEveryMs;
    let everyMs: number = limits.default;
    if (everyText !== null) {
      const ms = parseDuration(everyText);
      if (ms === null || ms < limits.min || ms > limits.max) return refuse(words.usageBoardEvery(everyText));
      everyMs = ms;
    }
    const forLimits = TRIGGER_LIMITS.boardForMs;
    let forMs: number = forLimits.default;
    if (forText !== null) {
      const ms = parseDuration(forText);
      if (ms === null || ms < forLimits.min || ms > forLimits.max) return refuse(words.usageBoardFor(forText));
      forMs = ms;
    }
    const watch: TriggerBoardWatch = reaches !== null ? { kind: "reaches-stage", stage: reaches } : { kind: "event-recorded", name: onEvent! };
    return { kind: "add", label, watch, everyMs, forMs, ...withWake, board: board! };
  }
  if (at !== null && cron !== null) return refuse(words.usageTwoSources("--at", "--cron"));
  if (at !== null && everyText !== null) return refuse(words.usageTwoSources("--at", "--every"));
  if (cron !== null && everyText !== null) return refuse(words.usageTwoSources("--cron", "--every"));

  if (command !== null) {
    if (at !== null) return refuse(words.usageClockWithCommand("--at"));
    if (cron !== null) return refuse(words.usageClockWithCommand("--cron"));
    let everyMs: number = TRIGGER_LIMITS.everyMs.default;
    if (everyText !== null) {
      const ms = parseDuration(everyText);
      if (ms === null || ms < EVERY_LIMITS.min || ms > EVERY_LIMITS.max) return refuse(words.usageEveryWithCommand(everyText));
      everyMs = ms;
    }
    let forMs: number = TRIGGER_LIMITS.forMs.default;
    if (forText !== null) {
      const ms = durationOption("--for", forText, FOR_LIMITS);
      if (typeof ms !== "number") return ms;
      forMs = ms;
    }
    if (command.trim() === "") return refuse(words.USAGE_NO_COMMAND);
    if (command.includes("\0")) return refuse(words.USAGE_COMMAND_NUL);
    const maxBytes = TRIGGER_LIMITS.commandMaxBytes;
    if (Buffer.byteLength(command, "utf8") > maxBytes) return refuse(words.usageCommandTooLong(maxBytes));
    return { kind: "add", label: label ?? defaultLabel(command), command, everyMs, forMs, ...withBoard };
  }

  if (at !== null) {
    if (forText !== null) return refuse(words.USAGE_AT_FOR);
    const when = parseAtTime(at, now);
    if (when === null) return refuse(words.usageAt(at));
    if (!atInRange(when, now)) return refuse(words.usageAtRange(at, formatResetTime(when, now)));
    const clock: TriggerClock = { kind: "at", at: when };
    return { kind: "add", label: label ?? cut(words.atWords(clockMinute(when))), clock, forMs: when - now, ...withBoard };
  }

  if (cron === null && everyText === null) return refuse(words.USAGE_NO_SOURCE);

  let forMs: number = TRIGGER_LIMITS.clockForMs.default;
  if (forText !== null) {
    const ms = parseDuration(forText);
    const limits = TRIGGER_LIMITS.clockForMs;
    if (ms === null || ms < limits.min || ms > limits.max) return refuse(words.usageClockFor(forText));
    forMs = ms;
  }
  const deadline = now + forMs;
  if (cron !== null) {
    const schedule = parseCron(cron);
    if ("usage" in schedule) return refuse(schedule.usage);
    const clock: TriggerClock = { kind: "cron", expr: schedule.expr, tz: localZone() };
    if (nextDue(clock, now, now, deadline) === null) return refuse(words.usageCronNeverDue(schedule.expr, formatResetTime(deadline, now)));
    return { kind: "add", label: label ?? cut(words.cronWords(schedule.expr)), clock, forMs, ...withBoard };
  }
  const everyMs = parseDuration(everyText!);
  const limits = TRIGGER_LIMITS.clockEveryMs;
  if (everyMs === null || everyMs < limits.min || everyMs > limits.max) return refuse(words.usageEveryClock(everyText!));
  if (now + everyMs > deadline) return refuse(words.usageEveryNeverDue(formatDuration(everyMs), formatResetTime(deadline, now)));
  const clock: TriggerClock = { kind: "every", everyMs };
  return { kind: "add", label: label ?? cut(words.everyWords(formatDuration(everyMs))), clock, forMs, ...withBoard };
}

function cut(text: string): string {
  return [...text].slice(0, TRIGGER_LIMITS.labelDefaultChars).join("");
}
