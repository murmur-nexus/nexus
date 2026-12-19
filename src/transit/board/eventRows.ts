import { NEEDS_HUMAN_CLEAR_KINDS, applyNeedsHuman, foldNeedsHuman, type NeedsHumanEntry } from "./needsHuman.js";
import type { BoardEvent } from "./types.js";

// The rows of `events` and of its projection `needs_human`, shared by the
// content store and the migration that created the projection.

/** A prepared statement, as both bindings (better-sqlite3, doltlite) shape it. */
export interface StatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

type Prepare = (sql: string) => StatementLike;

export const EVENT_COLUMNS = "event_id, board_id, card_id, kind, name, payload, needs_human, reason, at, actor, actor_reason";

/**
 * The columns `events` had at content schema v4 through v9: what the migration
 * that built `needs_human` (v4) can read, before `actor` and `actor_reason`
 * exist. Rows read through it carry `actor: null, actorReason: null`.
 */
const EVENT_COLUMNS_V4 = "event_id, board_id, card_id, kind, name, payload, needs_human, reason, at, NULL AS actor, NULL AS actor_reason";

export interface EventRow {
  event_id: string;
  board_id: string;
  card_id: string | null;
  kind: string;
  name: string | null;
  payload: string | null;
  needs_human: number;
  reason: string | null;
  at: number;
  actor: string | null;
  actor_reason: string | null;
}

export function fromJson(text: string | null): unknown {
  return text === null ? null : JSON.parse(text);
}

export function toEvent(row: EventRow): BoardEvent {
  return {
    eventId: row.event_id,
    boardId: row.board_id,
    cardId: row.card_id,
    kind: row.kind,
    name: row.name,
    payload: fromJson(row.payload),
    needsHuman: row.needs_human === 1,
    reason: row.reason,
    at: row.at,
    actor: row.actor ?? null,
    actorReason: row.actor_reason ?? null,
  };
}

export const NEEDS_HUMAN_COLUMNS = "card_id, event_id, since_event_id, kind, name, reason, raised_at, since";

export interface NeedsHumanRow {
  card_id: string;
  event_id: string;
  since_event_id: string;
  kind: string;
  name: string | null;
  reason: string;
  raised_at: number;
  since: number;
}

export function toEntry(row: NeedsHumanRow): NeedsHumanEntry {
  return {
    cardId: row.card_id,
    eventId: row.event_id,
    sinceEventId: row.since_event_id,
    kind: row.kind,
    name: row.name,
    reason: row.reason,
    raisedAt: row.raised_at,
    since: row.since,
  };
}

/**
 * Every event, oldest first, read through EVENT_COLUMNS_V4 so the v4 migration
 * can call it: the needs_human fold needs no actor, and every row comes back
 * with `actor` and `actorReason` null.
 */
function readAllEvents(prepare: Prepare): BoardEvent[] {
  return (prepare(`SELECT ${EVENT_COLUMNS_V4} FROM events ORDER BY event_id`).all() as EventRow[]).map(toEvent);
}

/** The open items, oldest first. */
export function readNeedsHuman(prepare: Prepare, cardId: string | null): NeedsHumanEntry[] {
  const rows = prepare(
    `SELECT ${NEEDS_HUMAN_COLUMNS} FROM needs_human WHERE (@cardId IS NULL OR card_id = @cardId) ORDER BY since_event_id`,
  ).all({ cardId }) as NeedsHumanRow[];
  return rows.map(toEntry);
}

function writeEntry(prepare: Prepare, entry: NeedsHumanEntry): void {
  prepare(
    `INSERT INTO needs_human (${NEEDS_HUMAN_COLUMNS})
     VALUES (@cardId, @eventId, @sinceEventId, @kind, @name, @reason, @raisedAt, @since)
     ON CONFLICT (card_id) DO UPDATE SET
       event_id = excluded.event_id, since_event_id = excluded.since_event_id, kind = excluded.kind,
       name = excluded.name, reason = excluded.reason, raised_at = excluded.raised_at, since = excluded.since`,
  ).run({
    cardId: entry.cardId,
    eventId: entry.eventId,
    sinceEventId: entry.sinceEventId,
    kind: entry.kind,
    name: entry.name,
    reason: entry.reason,
    raisedAt: entry.raisedAt,
    since: entry.since,
  });
}

/** Applies one just-written event to the projection, through the same step the fold uses. */
export function stepNeedsHuman(prepare: Prepare, event: BoardEvent): void {
  if (event.cardId === null) return;
  if (!event.needsHuman && !(NEEDS_HUMAN_CLEAR_KINDS as readonly string[]).includes(event.kind)) return;
  const state = new Map(readNeedsHuman(prepare, event.cardId).map((e) => [e.cardId, e]));
  const had = state.has(event.cardId);
  applyNeedsHuman(state, event);
  const entry = state.get(event.cardId);
  if (entry !== undefined) writeEntry(prepare, entry);
  else if (had) prepare("DELETE FROM needs_human WHERE card_id = ?").run(event.cardId);
}

/** Replaces the projection with the fold of every event; returns the fold. */
export function rebuildNeedsHumanRows(prepare: Prepare): NeedsHumanEntry[] {
  const entries = foldNeedsHuman(readAllEvents(prepare));
  prepare("DELETE FROM needs_human").run();
  for (const entry of entries) writeEntry(prepare, entry);
  return entries;
}
