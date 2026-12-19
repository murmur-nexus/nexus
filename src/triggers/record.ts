// What one wait is: where it looks, what counts as done, what happens then, and how
// long it may take. Each part names its kind, so a later kind of source, condition or
// action is a new variant rather than a new field.
//
// The record is plain JSON-safe data (numbers, strings, nulls, arrays and plain
// objects) and carries `v: 1`, so it can be written to a file as it is. What exists
// only while a check runs (its timer, its AbortController, when it started) is the
// runner's and never appears here.

export type TriggerOrigin = "person" | "capsule";

/**
 * Who may run it. `project`: any nexus window open on the work folder, or the project's
 * transit daemon; it outlives the window that added it. `session`: only the window that
 * owns it (`owner`); it ends when that window closes.
 */
export type TriggerScope = "project" | "session";

export type TriggerState =
  | "awaiting-approval"
  | "waiting"
  | "fired"
  | "expired"
  | "cancelled"
  | "refused";

/** A shell command run by `/bin/sh -c` on the host, in `cwd`, every `everyMs`. */
export interface TriggerCommandSource {
  kind: "command";
  command: string;
  cwd: string;
  everyMs: number;
}

/**
 * When a clock is due. `at` is epoch milliseconds and fires once. `every` is due at
 * `startedAt + n × everyMs` (n = 1, 2, …). `cron` is due at each local minute its five
 * fields match, in the zone `tz` it was added in (the process's own zone).
 */
export type TriggerClock =
  | { kind: "at"; at: number }
  | { kind: "every"; everyMs: number }
  | { kind: "cron"; expr: string; tz: string };

/** Nothing runs: the trigger fires when its clock is due. */
interface TriggerClockSource {
  kind: "clock";
  clock: TriggerClock;
}

/** A Transit card as a trigger names it: its id, and its number and title when the trigger was added. */
export interface TriggerCardRef {
  cardId: string;
  number: number;
  title: string;
}

/**
 * A Transit board read every `everyMs` through its board service. `project` is the
 * board's project folder, absolute. `card` is the card it watches; null: any card (only
 * an `event-recorded` condition).
 */
export interface TriggerBoardSource {
  kind: "board";
  project: string;
  card: TriggerCardRef | null;
  everyMs: number;
}

export type TriggerSource = TriggerCommandSource | TriggerClockSource | TriggerBoardSource;

/**
 * `exit-zero`: evaluated by nexus from a check's exit code. `due`: a clock came due.
 * `reaches-stage`: the board's card is in `stage`, or entered it since the start.
 * `event-recorded`: a domain event `name` was recorded since the start. Names are
 * compared as text; nothing reads an event's meaning.
 */
export type TriggerCondition =
  | { kind: "exit-zero" }
  | { kind: "due" }
  | { kind: "reaches-stage"; stage: string }
  | { kind: "event-recorded"; name: string };

/**
 * `tell-person`: a block in the person's transcript. `wake`: a message to this window's
 * capsule, starting with the wake prefix and holding `prompt`; its transcript row tells
 * the person too.
 */
export type TriggerAction = { kind: "tell-person" } | { kind: "wake"; prompt: string; conversation: string | null } | TriggerEventAction;

/**
 * Records the domain event `name` on `card` of the board in `project`, as `nexus transit
 * event` does by hand, and tells the person. `confirms` (the stage whose `confirmed_by`
 * is `name`, and the stage after it) and `raises` (whether `domain_events.needs_human`
 * lists it) were read from the preset at add, for the person who approves it; what a
 * fire really does is worked out by the event command when it runs.
 */
export interface TriggerEventAction {
  kind: "transit-event";
  project: string;
  name: string;
  card: TriggerCardRef;
  confirms: { stage: string; to: string | null } | null;
  raises: boolean;
}

/**
 * A wake fired where no capsule could take it (by the transit daemon, or by a window
 * running another conversation), waiting in the file for a window to take it.
 */
export interface TriggerPendingWake {
  /** The whole message, as wake.ts's wakeOf built it. */
  text: string;
  dueAt: number;
  ranAt: number;
  /** Which fire it is (the record's `fires` when it fired). */
  fire: number;
}

/**
 * `deadlineAt` is epoch milliseconds. Before approval it is when an unanswered request
 * lapses; from the start it is `start + forMs`.
 */
interface TriggerLifetime {
  forMs: number;
  deadlineAt: number;
}

export type TriggerHistoryEvent =
  | "requested"
  | "added"
  | "approved"
  | "refused"
  | "changed"
  | "fired"
  | "expired"
  | "cancelled"
  | "woke"
  | "wake-held"
  | "wake-coalesced"
  | "wake-undelivered"
  | "claimed"
  | "released"
  | "renewed"
  | "event-recorded"
  | "event-not-recorded";

export interface TriggerHistoryEntry {
  /** Epoch milliseconds. */
  at: number;
  event: TriggerHistoryEvent;
  /** A short fact about the moment, like `check 3 exited 0`; null when there is none. */
  detail: string | null;
  /** On `fired` (always) and on wake events about a fire: when that fire was due. */
  dueAt?: number;
  /** On `fired` (always) and on wake events about a fire: when that fire ran. */
  ranAt?: number;
  /** The runner id that wrote it: `win_…`, `dmn_…`, or `cli` for a shell. */
  by?: string;
  /** On a late `fired`: how many due times this one fire stands for. */
  missed?: number;
  /** On a late `fired`: the earliest of those due times. */
  firstDueAt?: number;
}

export interface TriggerRecord {
  v: 1;
  /** `t1`, `t2`, … per work folder, from its lease file's counter; never reused. */
  id: string;
  label: string;
  origin: TriggerOrigin;
  scope: TriggerScope;
  /** Session scope: the runner id of the window that owns it; null for project scope (and before approval). */
  owner: string | null;
  state: TriggerState;
  source: TriggerSource;
  condition: TriggerCondition;
  action: TriggerAction;
  lifetime: TriggerLifetime;
  /** When it was added or requested. */
  createdAt: number;
  /** When its first check could run: the add, or the approval; null before approval. */
  startedAt: number | null;
  /** When it reached an ended state; null while live. */
  endedAt: number | null;
  /** Checks that finished: an exit 0, a non-zero exit, a 124 or a 127. */
  checks: number;
  lastExit: number | null;
  /** The last non-empty output line of the last finished check, cleaned and cut. */
  lastOutput: string | null;
  /** When the last finished check finished. */
  lastCheckAt: number | null;
  /** How many times it fired: at most 1 for a command or an `at` clock. */
  fires: number;
  /** The next due time of a started clock source; null otherwise. */
  nextDueAt: number | null;
  /** A wake that fired where no capsule could take it; null when none waits. */
  pendingWake: TriggerPendingWake | null;
  /** How far a window has shown this trigger's history to a person; null before any did. */
  shownAt: number | null;
  /** An `event-recorded` board source: the last event id it read (event ids only rise); null before any. */
  boardCursor: string | null;
  history: TriggerHistoryEntry[];
}

export const TRIGGER_LIMITS = {
  everyMs: { default: 30_000, min: 1_000, max: 3_600_000 },
  forMs: { default: 1_800_000, min: 1_000, max: 86_400_000 },
  /** A label left out is the command cut to this many characters. */
  labelDefaultChars: 40,
  labelMaxChars: 80,
  commandMaxBytes: 4000,
  /** Live triggers one work folder holds, of every scope, those awaiting approval included. */
  liveMax: 16,
  /** Of the live ones, how many may await approval at once. */
  awaitingMax: 4,
  /** A check still running after max(factor × every, floor) is killed and counts as 124. */
  checkLimitFactor: 5,
  checkLimitFloorMs: 60_000,
  /** The tail of a check's stdout and stderr nexus keeps. */
  outputKeepBytes: 64 * 1024,
  lastOutputChars: 200,
  /** `--every` with no command: a clock. */
  clockEveryMs: { min: 60_000, max: 86_400_000 },
  /** `--for` of a repeating clock (`--every` with no command, `--cron`). */
  clockForMs: { default: 28_800_000, min: 60_000, max: 86_400_000 },
  /** How far ahead `--at` may be. */
  atMaxAheadMs: 86_400_000,
  wakePromptMaxBytes: 4000,
  /**
   * The longest a clock timer is armed for. A Node timer does not count the time a
   * suspended machine sleeps, so a timer is re-armed until the wall clock says the moment
   * has come; this bounds how late a fire is after the machine wakes.
   */
  recheckMs: 60_000,
  /** An ended trigger's file is deleted this long after it ended. */
  endedKeepMs: 7 * 24 * 3_600_000,
  /** History entries a file keeps: the first, and the newest after it. */
  historyMax: 500,
  /** `--every` of a board source: how often it reads the board. */
  boardEveryMs: { default: 30_000, min: 5_000, max: 3_600_000 },
  /** `--for` of a board source. */
  boardForMs: { default: 28_800_000, min: 60_000, max: 86_400_000 },
} as const;

/**
 * Whether a fire was late: it stands for more than one due time, or it ran more than one
 * re-check step after the earliest of them.
 */
export function isLateFire(entry: Pick<TriggerHistoryEntry, "dueAt" | "ranAt" | "missed" | "firstDueAt">): boolean {
  if (entry.dueAt === undefined || entry.ranAt === undefined) return false;
  if ((entry.missed ?? 1) > 1) return true;
  return entry.ranAt - (entry.firstDueAt ?? entry.dueAt) > TRIGGER_LIMITS.recheckMs;
}

/** The exit a check gets when its time limit killed it. */
export const CHECK_TIMED_OUT_EXIT = 124;
/** The exit a check gets when its command could not start. */
export const CHECK_NOT_STARTED_EXIT = 127;

export function isLive(record: Pick<TriggerRecord, "state">): boolean {
  return record.state === "awaiting-approval" || record.state === "waiting";
}

/** Whether a fire leaves it live: an `every` or a `cron` clock. A board source fires once. */
export function isRepeating(record: Pick<TriggerRecord, "source">): boolean {
  return record.source.kind === "clock" && record.source.clock.kind !== "at";
}

/** The newest `fired` entry, which always carries `dueAt` and `ranAt`. */
export function lastFire(record: Pick<TriggerRecord, "history">): TriggerHistoryEntry | null {
  for (let i = record.history.length - 1; i >= 0; i--) if (record.history[i].event === "fired") return record.history[i];
  return null;
}

/**
 * Whether a wake of this trigger is held in the window: its newest wake event says it
 * was held or replaced, and nothing delivered or dropped it since.
 */
export function wakeHeld(record: Pick<TriggerRecord, "history">): boolean {
  for (let i = record.history.length - 1; i >= 0; i--) {
    const event = record.history[i].event;
    if (event === "wake-held" || event === "wake-coalesced") return true;
    if (event === "woke" || event === "wake-undelivered" || event === "fired") return false;
  }
  return false;
}

/**
 * Who runs a trigger, as `list` and the strip say it; null for an ended one. `paused`:
 * nothing holds its lease. `changed`: waiting, but its seal does not verify, so nothing
 * runs it.
 */
export type TriggerRunBy =
  | { kind: "this-window" }
  | { kind: "window"; pid: number | null; host: string | null }
  | { kind: "daemon"; pid: number | null; host: string | null }
  | { kind: "paused"; scope: TriggerScope }
  | { kind: "changed" }
  | { kind: "awaiting" };
