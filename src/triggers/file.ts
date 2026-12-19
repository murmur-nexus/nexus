// One trigger as one TOML file, `<work folder>/.nexus/<words>/t<n>.toml`.
//
// Each key is the snake_case form of the record's camelCase field; each part of the
// record is a table (`[source]`, `[action]`, …) and its history is `[[history]]`. TOML has
// no null, so a null field is an absent key. Times are integer epoch milliseconds.
//
// Decoding is strict: a missing or unknown key, a wrong type, an unknown kind or state,
// an id that is not the file's, `v` other than 1, a non-integer number or a file over
// 256 KiB makes the file unreadable, with the reason. An unreadable file is never run,
// rewritten or deleted. `decodeTriggerFile(encodeTriggerFile(r))` deep-equals `r`.

import { parse, stringify } from "smol-toml";

import type {
  TriggerAction,
  TriggerCardRef,
  TriggerClock,
  TriggerCondition,
  TriggerHistoryEntry,
  TriggerHistoryEvent,
  TriggerOrigin,
  TriggerPendingWake,
  TriggerRecord,
  TriggerScope,
  TriggerSource,
  TriggerState,
} from "./record.js";
import { FILE_COMMENT } from "./words.js";
import { errorMessage } from "../util.js";

export const TRIGGER_FILE_MAX_BYTES = 256 * 1024;

/** The only names in the folder that are trigger files. */
const TRIGGER_FILE_NAME = /^t[1-9][0-9]*\.toml$/;

/** A person's seal: when it was made, and the HMAC over the record (seal.ts). */
export interface TriggerApproval {
  at: number;
  mac: string;
}

export interface DecodedTriggerFile {
  record: TriggerRecord;
  approval: TriggerApproval | null;
}

export function triggerFileName(id: string): string {
  return `${id}.toml`;
}

/** `t3` for `t3.toml`; null for any other name. */
export function idOfFileName(name: string): string | null {
  return TRIGGER_FILE_NAME.test(name) ? name.slice(0, -".toml".length) : null;
}

const STATES: readonly TriggerState[] = ["awaiting-approval", "waiting", "fired", "expired", "cancelled", "refused"];
const ORIGINS: readonly TriggerOrigin[] = ["person", "capsule"];
const SCOPES: readonly TriggerScope[] = ["project", "session"];
const EVENTS: readonly TriggerHistoryEvent[] = [
  "requested", "added", "approved", "refused", "changed", "fired", "expired", "cancelled",
  "woke", "wake-held", "wake-coalesced", "wake-undelivered", "claimed", "released", "renewed",
  "event-recorded", "event-not-recorded",
];

type Table = Record<string, unknown>;

/** Sets `key` only when `value` is neither null nor undefined. */
function put(table: Table, key: string, value: unknown): void {
  if (value !== null && value !== undefined) table[key] = value;
}

function cardTable(card: TriggerCardRef): Table {
  return { card_id: card.cardId, number: card.number, title: card.title };
}

function sourceTable(source: TriggerSource): Table {
  if (source.kind === "command") return { kind: "command", command: source.command, cwd: source.cwd, every_ms: source.everyMs };
  if (source.kind === "board") {
    const t: Table = { kind: "board", project: source.project, every_ms: source.everyMs };
    if (source.card) t.card = cardTable(source.card);
    return t;
  }
  const clock = source.clock;
  const c: Table = { kind: clock.kind };
  if (clock.kind === "at") c.at = clock.at;
  else if (clock.kind === "every") c.every_ms = clock.everyMs;
  else {
    c.expr = clock.expr;
    c.tz = clock.tz;
  }
  return { kind: "clock", clock: c };
}

function conditionTable(condition: TriggerCondition): Table {
  if (condition.kind === "reaches-stage") return { kind: condition.kind, stage: condition.stage };
  if (condition.kind === "event-recorded") return { kind: condition.kind, name: condition.name };
  return { kind: condition.kind };
}

function actionTable(action: TriggerAction): Table {
  if (action.kind === "tell-person") return { kind: "tell-person" };
  if (action.kind === "transit-event") {
    const t: Table = { kind: "transit-event", project: action.project, name: action.name, raises: action.raises, card: cardTable(action.card) };
    if (action.confirms) {
      const c: Table = { stage: action.confirms.stage };
      put(c, "to", action.confirms.to);
      t.confirms = c;
    }
    return t;
  }
  const t: Table = { kind: "wake", prompt: action.prompt };
  put(t, "conversation", action.conversation);
  return t;
}

function historyTable(entry: TriggerHistoryEntry): Table {
  const t: Table = { at: entry.at, event: entry.event };
  put(t, "by", entry.by);
  put(t, "detail", entry.detail);
  put(t, "due_at", entry.dueAt);
  put(t, "ran_at", entry.ranAt);
  put(t, "missed", entry.missed);
  put(t, "first_due_at", entry.firstDueAt);
  return t;
}

/** The file's text: the comment line, then the record, then its seal when it has one. */
export function encodeTriggerFile(record: TriggerRecord, approval: TriggerApproval | null = null): string {
  const t: Table = { v: record.v, id: record.id, label: record.label, origin: record.origin, scope: record.scope };
  put(t, "owner", record.owner);
  t.state = record.state;
  t.created_at = record.createdAt;
  put(t, "started_at", record.startedAt);
  put(t, "ended_at", record.endedAt);
  t.checks = record.checks;
  put(t, "last_exit", record.lastExit);
  put(t, "last_output", record.lastOutput);
  put(t, "last_check_at", record.lastCheckAt);
  t.fires = record.fires;
  put(t, "next_due_at", record.nextDueAt);
  put(t, "shown_at", record.shownAt);
  put(t, "board_cursor", record.boardCursor);
  t.source = sourceTable(record.source);
  t.condition = conditionTable(record.condition);
  t.action = actionTable(record.action);
  t.lifetime = { for_ms: record.lifetime.forMs, deadline_at: record.lifetime.deadlineAt };
  if (record.pendingWake) {
    const p = record.pendingWake;
    t.pending_wake = { text: p.text, due_at: p.dueAt, ran_at: p.ranAt, fire: p.fire };
  }
  if (approval) t.approval = { at: approval.at, mac: approval.mac };
  if (record.history.length > 0) t.history = record.history.map(historyTable);
  return `${FILE_COMMENT}\n${stringify(t)}\n`;
}

// ── Decoding ──────────────────────────────────────────────────────────────────

class Unreadable extends Error {}

function fail(reason: string): never {
  throw new Unreadable(reason);
}

function isTable(value: unknown): value is Table {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

/** Reads the keys of one table, and refuses any it did not read. */
class Reader {
  private readonly read = new Set<string>();
  constructor(private readonly t: Table, private readonly where: string) {}

  private name(key: string): string {
    return this.where ? `${this.where}.${key}` : key;
  }

  private value(key: string, required: boolean): unknown {
    this.read.add(key);
    const value = this.t[key];
    if (value === undefined && required) fail(`missing key ${this.name(key)}`);
    return value;
  }

  string(key: string): string;
  string(key: string, optional: true): string | null;
  string(key: string, optional = false): string | null {
    const value = this.value(key, !optional);
    if (value === undefined) return null;
    if (typeof value !== "string") fail(`${this.name(key)} is not a string`);
    return value;
  }

  int(key: string): number;
  int(key: string, optional: true): number | null;
  int(key: string, optional = false): number | null {
    const value = this.value(key, !optional);
    if (value === undefined) return null;
    if (typeof value !== "bigint") fail(`${this.name(key)} is not an integer`);
    const n = Number(value);
    if (!Number.isSafeInteger(n)) fail(`${this.name(key)} is out of range`);
    return n;
  }

  bool(key: string): boolean {
    const value = this.value(key, true);
    if (typeof value !== "boolean") fail(`${this.name(key)} is not true or false`);
    return value;
  }

  oneOf<T extends string>(key: string, allowed: readonly T[], what: string): T {
    const value = this.string(key);
    if (!(allowed as readonly string[]).includes(value)) fail(`unknown ${what} "${value}"`);
    return value as T;
  }

  table(key: string): Reader;
  table(key: string, optional: true): Reader | null;
  table(key: string, optional = false): Reader | null {
    const value = this.value(key, !optional);
    if (value === undefined) return null;
    if (!isTable(value)) fail(`${this.name(key)} is not a table`);
    return new Reader(value, this.name(key));
  }

  tables(key: string): Reader[] {
    const value = this.value(key, false);
    if (value === undefined) return [];
    if (!Array.isArray(value)) fail(`${this.name(key)} is not a list of tables`);
    return value.map((item, i) => {
      if (!isTable(item)) fail(`${this.name(key)}[${i}] is not a table`);
      return new Reader(item, `${this.name(key)}[${i}]`);
    });
  }

  /** Refuses a key nothing read. */
  done(): void {
    for (const key of Object.keys(this.t)) if (!this.read.has(key)) fail(`unknown key ${this.name(key)}`);
  }
}

function readClock(r: Reader): TriggerClock {
  const kind = r.oneOf("kind", ["at", "every", "cron"] as const, "clock kind");
  let clock: TriggerClock;
  if (kind === "at") clock = { kind, at: r.int("at") };
  else if (kind === "every") clock = { kind, everyMs: r.int("every_ms") };
  else clock = { kind, expr: r.string("expr"), tz: r.string("tz") };
  r.done();
  return clock;
}

function readCard(r: Reader): TriggerCardRef {
  const card = { cardId: r.string("card_id"), number: r.int("number"), title: r.string("title") };
  r.done();
  return card;
}

function readSource(r: Reader): TriggerSource {
  const kind = r.oneOf("kind", ["command", "clock", "board"] as const, "source kind");
  let source: TriggerSource;
  if (kind === "command") source = { kind, command: r.string("command"), cwd: r.string("cwd"), everyMs: r.int("every_ms") };
  else if (kind === "board") {
    const project = r.string("project");
    const card = r.table("card", true);
    source = { kind, project, card: card ? readCard(card) : null, everyMs: r.int("every_ms") };
  } else source = { kind, clock: readClock(r.table("clock")) };
  r.done();
  return source;
}

function readCondition(r: Reader): TriggerCondition {
  const kind = r.oneOf("kind", ["exit-zero", "due", "reaches-stage", "event-recorded"] as const, "condition kind");
  let condition: TriggerCondition;
  if (kind === "reaches-stage") condition = { kind, stage: r.string("stage") };
  else if (kind === "event-recorded") condition = { kind, name: r.string("name") };
  else condition = { kind };
  r.done();
  return condition;
}

function readAction(r: Reader): TriggerAction {
  const kind = r.oneOf("kind", ["tell-person", "wake", "transit-event"] as const, "action kind");
  let action: TriggerAction;
  if (kind === "tell-person") action = { kind };
  else if (kind === "wake") action = { kind, prompt: r.string("prompt"), conversation: r.string("conversation", true) };
  else {
    const project = r.string("project");
    const name = r.string("name");
    const raises = r.bool("raises");
    const card = readCard(r.table("card"));
    const c = r.table("confirms", true);
    let confirms: { stage: string; to: string | null } | null = null;
    if (c) {
      confirms = { stage: c.string("stage"), to: c.string("to", true) };
      c.done();
    }
    action = { kind, project, name, card, confirms, raises };
  }
  r.done();
  return action;
}

function readPendingWake(r: Reader): TriggerPendingWake {
  const pending = { text: r.string("text"), dueAt: r.int("due_at"), ranAt: r.int("ran_at"), fire: r.int("fire") };
  r.done();
  return pending;
}

function readHistory(r: Reader): TriggerHistoryEntry {
  const at = r.int("at");
  const event = r.oneOf("event", EVENTS, "history event");
  const by = r.string("by", true);
  const detail = r.string("detail", true);
  const dueAt = r.int("due_at", true);
  const ranAt = r.int("ran_at", true);
  const missed = r.int("missed", true);
  const firstDueAt = r.int("first_due_at", true);
  r.done();
  // An absent key stays absent, so a decoded entry deep-equals the one encoded.
  const out: TriggerHistoryEntry = { at, event, detail };
  if (dueAt !== null) out.dueAt = dueAt;
  if (ranAt !== null) out.ranAt = ranAt;
  if (by !== null) out.by = by;
  if (missed !== null) out.missed = missed;
  if (firstDueAt !== null) out.firstDueAt = firstDueAt;
  return out;
}

function readApproval(r: Reader): TriggerApproval {
  const approval = { at: r.int("at"), mac: r.string("mac") };
  if (!/^[0-9a-f]{64}$/.test(approval.mac)) fail("approval.mac is not 64 lowercase hex digits");
  r.done();
  return approval;
}

/**
 * The record a file holds, and its seal; or why it is unreadable. `fileName` is the
 * file's own name: an `id` that is not the name's makes the file unreadable.
 */
export function decodeTriggerFile(text: string, fileName: string): DecodedTriggerFile | { unreadable: string } {
  if (Buffer.byteLength(text, "utf8") > TRIGGER_FILE_MAX_BYTES) return { unreadable: `larger than ${TRIGGER_FILE_MAX_BYTES / 1024} KiB` };
  let doc: Table;
  try {
    doc = parse(text, { integersAsBigInt: true });
  } catch (err) {
    const first = (errorMessage(err)).split("\n")[0];
    return { unreadable: `not TOML: ${first}` };
  }
  try {
    const r = new Reader(doc, "");
    const v = r.int("v");
    if (v !== 1) fail(`v is ${v}, not 1`);
    const id = r.string("id");
    const expected = idOfFileName(fileName);
    if (id !== expected) fail(`id ${id} does not match the file ${fileName}`);
    const record: TriggerRecord = {
      v: 1,
      id,
      label: r.string("label"),
      origin: r.oneOf("origin", ORIGINS, "origin"),
      scope: r.oneOf("scope", SCOPES, "scope"),
      owner: r.string("owner", true),
      state: r.oneOf("state", STATES, "state"),
      source: readSource(r.table("source")),
      condition: readCondition(r.table("condition")),
      action: readAction(r.table("action")),
      lifetime: (() => {
        const l = r.table("lifetime");
        const lifetime = { forMs: l.int("for_ms"), deadlineAt: l.int("deadline_at") };
        l.done();
        return lifetime;
      })(),
      createdAt: r.int("created_at"),
      startedAt: r.int("started_at", true),
      endedAt: r.int("ended_at", true),
      checks: r.int("checks"),
      lastExit: r.int("last_exit", true),
      lastOutput: r.string("last_output", true),
      lastCheckAt: r.int("last_check_at", true),
      fires: r.int("fires"),
      nextDueAt: r.int("next_due_at", true),
      pendingWake: (() => {
        const p = r.table("pending_wake", true);
        return p ? readPendingWake(p) : null;
      })(),
      shownAt: r.int("shown_at", true),
      boardCursor: r.string("board_cursor", true),
      history: r.tables("history").map(readHistory),
    };
    const a = r.table("approval", true);
    const approval = a ? readApproval(a) : null;
    r.done();
    return { record, approval };
  } catch (err) {
    if (err instanceof Unreadable) return { unreadable: err.message };
    throw err;
  }
}
