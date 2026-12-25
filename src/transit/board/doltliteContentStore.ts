import fs from "node:fs";

import { describeBoardFile } from "./boardFile.js";
import { isBusyError, toBoardError, withBusyRetry, type BusyPolicy } from "./busy.js";
import type { ContentReader, ContentStore, ContentTx, GcResult, WriteGuard } from "./contentStore.js";
import type { DoltliteDatabase, DoltliteStatement } from "./doltlite.js";
import { matchCommitPrefix } from "./commitRef.js";
import { BoardConstraintError, BoardNotFoundError, type BoardError } from "./errors.js";
import {
  EVENT_COLUMNS,
  NEEDS_HUMAN_COLUMNS,
  fromJson,
  readNeedsHuman,
  rebuildNeedsHumanRows,
  stepNeedsHuman,
  toEntry,
  toEvent,
  type EventRow,
  type NeedsHumanRow,
} from "./eventRows.js";
import { assertNewEvent } from "./events.js";
import { ChangeJournal, commitAuthor, DEFAULT_BOARD_HISTORY, formatCommitMessage, type BoardCommit, type BoardHistory } from "./history.js";
import { CARD_ID_PATTERN, isV7Hex, newId, nextIdAfter } from "./ids.js";
import type { NeedsHumanEntry } from "./needsHuman.js";
import type {
  BoardEvent,
  BoardLogEntry,
  CardField,
  CardSnapshot,
  CardStatus,
  CommitLookup,
  Deliverable,
  FieldType,
  NewCard,
  NewDeliverable,
  NewEvent,
  NewReport,
  NewRunProfile,
  NewStageNote,
  NewTransition,
  Report,
  ReportOutcome,
  RunProfile,
  SchemaFileReport,
  StageNote,
  StoredCard,
  Transition,
  TransitionExit,
  TransitionOutcome,
} from "./types.js";
import { WriterQueue } from "./writer.js";
import { readStoredTouches, storedTouches, touchesText } from "../touches.js";

/** The gap a card gets above the largest position in its stage when none is given. */
const POSITION_STEP = 1024;

/** Reads the bound clock once (D6). A value that is not a safe integer is misuse. */
export function readClock(clock: () => number): number {
  const now = clock();
  if (!Number.isSafeInteger(now)) {
    throw new TypeError(`the board clock must return an integer epoch-millisecond time, got ${String(now)}`);
  }
  return now;
}

/** Fills in a brand-new content file inside its creation transaction: the one `board` row. Returns its board id. */
export function initializeContentFile(db: { prepare(sql: string): { run(...params: unknown[]): unknown } }, now: number): string {
  const boardId = newId("brd", now);
  db.prepare("INSERT INTO board (id, board_id, next_number, created_at) VALUES (1, ?, 1, ?)").run(boardId, now);
  return boardId;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function rejectThenable(value: PromiseLike<unknown>, what: string): never {
  // The callback's own promise may still reject later; it is not ours to report.
  Promise.resolve(value).catch(() => undefined);
  throw new TypeError(`${what} callbacks must be synchronous: a board transaction cannot span an await`);
}

function toJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value) ?? null;
}

const CARD_COLUMNS =
  "card_id, board_id, number, title, stage, status, position, epic, legacy_id, archived_at, created_at, updated_at, touches";
const REPORT_COLUMNS = "report_id, card_id, stage, session_id, formation_id, script_id, outcome, summary, extra, track, visit, at";
const DELIVERABLE_COLUMNS =
  "deliverable_id, card_id, name, kind, uri, produced_by, report_id, at, superseded_at, superseded_by, sha256, size, content_note, git_blob, git_commit, commit_note";
const NOTE_COLUMNS = "card_id, stage, origin_stage, body, at";
const TRANSITION_COLUMNS =
  "transition_id, card_id, from_stage, from_track, to_stage, to_track, outcome, exit, report_id, session_id, formation_id, script_id, result_summary, actor, at, chosen_by, report_outcome";

/**
 * The content tables that hold a card's rows, each matched by its `card_id`. A
 * commit changed a card when it changed a row of one of these with the card's
 * id; `card_deps.depends_on` is not matched, so gaining a dependent is not a
 * change to the card. Every content table but `board` and `run_profiles` is
 * here: a run profile names its card but is the board's workload record.
 */
export const CARD_TABLES: readonly string[] = Object.freeze([
  "cards",
  "card_fields",
  "card_deps",
  "reports",
  "deliverables",
  "card_stage_notes",
  "transitions",
  "events",
  "card_unknown_keys",
  "needs_human",
]);

// dolt_log lists newest first, and several commits can share its one-second
// `date`: its own row order is the order, never the date.
const LOG_SQL = "SELECT commit_hash, committer, email, date, message FROM dolt_log LIMIT @limit";
const TOUCHED_SQL = CARD_TABLES.map(
  (t) => `SELECT to_commit AS hash FROM dolt_diff_${t} WHERE (to_card_id = @cardId OR from_card_id = @cardId) AND to_commit <> 'WORKING'`,
).join(" UNION ");
const PENDING_TABLES_SQL = "SELECT table_name FROM dolt_status";
const PARENT_SQL = "SELECT parent_hash FROM dolt_commit_ancestors WHERE commit_hash = @hash AND parent_index = 0";
/** How many of a card's events a snapshot keeps. */
const SNAPSHOT_EVENTS = 10;

interface LogRow {
  commit_hash: string;
  committer: string;
  email: string;
  date: string;
  message: string;
}

/** `dolt_log.date` is `YYYY-MM-DD HH:MM:SS` in UTC. */
function toLogEntry(row: LogRow): BoardLogEntry {
  return {
    hash: row.commit_hash,
    author: row.committer,
    email: row.email,
    at: Date.parse(`${row.date.replace(" ", "T")}Z`),
    message: row.message,
  };
}

interface CardRow {
  card_id: string;
  board_id: string;
  number: number;
  title: string;
  stage: string;
  status: CardStatus;
  position: number;
  epic: string | null;
  legacy_id: string | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  touches: string | null;
}

interface ReportRow {
  report_id: string;
  card_id: string;
  stage: string;
  session_id: string | null;
  formation_id: string | null;
  script_id: string | null;
  outcome: ReportOutcome;
  summary: string | null;
  extra: string | null;
  track: string | null;
  visit: number | null;
  at: number;
}

interface DeliverableRow {
  deliverable_id: string;
  card_id: string;
  name: string;
  kind: string;
  uri: string;
  produced_by: string;
  report_id: string;
  at: number;
  superseded_at: number | null;
  superseded_by: string | null;
  sha256: string | null;
  size: number | null;
  content_note: string | null;
  git_blob: string | null;
  git_commit: string | null;
  commit_note: string | null;
}

interface NoteRow {
  card_id: string;
  stage: string;
  origin_stage: string;
  body: string;
  at: number;
}

interface TransitionRow {
  transition_id: string;
  card_id: string;
  from_stage: string | null;
  from_track: string | null;
  to_stage: string | null;
  to_track: string | null;
  outcome: TransitionOutcome;
  exit: TransitionExit | null;
  report_id: string | null;
  report_outcome: ReportOutcome | null;
  session_id: string | null;
  formation_id: string | null;
  script_id: string | null;
  result_summary: string | null;
  actor: string;
  at: number;
  chosen_by: string | null;
}

function toCard(row: CardRow, dependsOn: string[]): StoredCard {
  return {
    cardId: row.card_id,
    boardId: row.board_id,
    number: row.number,
    title: row.title,
    stage: row.stage,
    status: row.status,
    position: row.position,
    epic: row.epic,
    legacyId: row.legacy_id,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    dependsOn,
    touches: readStoredTouches(row.touches),
  };
}

function toReport(row: ReportRow): Report {
  return {
    reportId: row.report_id,
    cardId: row.card_id,
    stage: row.stage,
    sessionId: row.session_id,
    formationId: row.formation_id,
    scriptId: row.script_id,
    outcome: row.outcome,
    summary: row.summary,
    extra: fromJson(row.extra),
    track: row.track,
    visit: row.visit,
    at: row.at,
  };
}

function toDeliverable(row: DeliverableRow): Deliverable {
  return {
    deliverableId: row.deliverable_id,
    cardId: row.card_id,
    name: row.name,
    kind: row.kind,
    uri: row.uri,
    producedBy: row.produced_by,
    reportId: row.report_id,
    at: row.at,
    supersededAt: row.superseded_at,
    supersededBy: row.superseded_by,
    content: {
      sha256: row.sha256,
      size: row.size,
      contentNote: row.content_note,
      gitBlob: row.git_blob,
      gitCommit: row.git_commit,
      commitNote: row.commit_note,
    },
  };
}

function toNote(row: NoteRow): StageNote {
  return { cardId: row.card_id, stage: row.stage, originStage: row.origin_stage, body: row.body, at: row.at };
}

function toTransition(row: TransitionRow): Transition {
  return {
    transitionId: row.transition_id,
    cardId: row.card_id,
    fromStage: row.from_stage,
    fromTrack: row.from_track,
    toStage: row.to_stage,
    toTrack: row.to_track,
    outcome: row.outcome,
    exit: row.exit,
    chosenBy: row.chosen_by,
    reportId: row.report_id,
    reportOutcome: row.report_outcome,
    sessionId: row.session_id,
    formationId: row.formation_id,
    scriptId: row.script_id,
    resultSummary: row.result_summary,
    actor: row.actor,
    at: row.at,
  };
}

export { toEvent } from "./eventRows.js";

type StatementCache = (sql: string) => DoltliteStatement;

const NAMED_PARAMETER = /@([A-Za-z_][A-Za-z0-9_]*)/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

// doltlite binds a named parameter missing from the object as NULL without a
// word, where better-sqlite3 threw; this restores the throw, so a renamed key
// can never write NULL into a row.
function requireNamedParameters(statement: DoltliteStatement, sql: string): DoltliteStatement {
  const names = [...new Set([...sql.matchAll(NAMED_PARAMETER)].map((m) => m[1]))];
  if (names.length === 0) return statement;
  const check = (params: unknown[]): void => {
    const [bound] = params;
    if (params.length !== 1 || !isPlainObject(bound)) {
      throw new TypeError(`a statement with named parameters takes one object of them: ${sql}`);
    }
    for (const name of names) {
      if (!Object.hasOwn(bound, name)) throw new TypeError(`missing named parameter @${name} for: ${sql}`);
    }
  };
  return {
    run: (...params) => (check(params), statement.run(...params)),
    get: (...params) => (check(params), statement.get(...params)),
    all: (...params) => (check(params), statement.all(...params)),
  };
}

function changesOf(result: { changes: number | bigint }): number {
  return Number(result.changes);
}

function pluck<T>(row: unknown): T | undefined {
  if (row === undefined || row === null) return undefined;
  return Object.values(row as Record<string, unknown>)[0] as T;
}

const PROFILE_COLUMNS =
  "profile_id, card_id, stage, address, capsule_key, run_id, fence, started_at, ended_at, memory_peak_bytes, cpu_usec, ramp_ms, unmeasured, whole_scope, peak_cores_milli, left_out_processes, left_out_bytes, resources_used";

interface ProfileRow {
  profile_id: string;
  card_id: string;
  stage: string;
  address: string;
  capsule_key: string;
  run_id: string;
  fence: number;
  started_at: number;
  ended_at: number;
  memory_peak_bytes: number | null;
  cpu_usec: number | null;
  ramp_ms: number | null;
  unmeasured: string | null;
  whole_scope: number | null;
  peak_cores_milli: number | null;
  left_out_processes: number | null;
  left_out_bytes: number | null;
  resources_used: string | null;
}

function toProfile(row: ProfileRow): RunProfile {
  return {
    profileId: row.profile_id,
    cardId: row.card_id,
    stage: row.stage,
    address: row.address,
    capsuleKey: row.capsule_key,
    runId: row.run_id,
    fence: row.fence,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    memoryPeakBytes: row.memory_peak_bytes,
    cpuUsec: row.cpu_usec,
    rampMs: row.ramp_ms,
    unmeasured: row.unmeasured,
    wholeScope: row.whole_scope === null ? null : row.whole_scope === 1,
    peakCoresMilli: row.peak_cores_milli,
    leftOutProcesses: row.left_out_processes,
    leftOutBytes: row.left_out_bytes,
    resourcesUsed: row.resources_used === null ? null : (JSON.parse(row.resources_used) as RunProfile["resourcesUsed"]),
  };
}

/** A non-negative safe integer, or null; anything else is misuse. */
function optionalCount(value: unknown, what: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new TypeError(`${what} must be a non-negative number or null, got ${String(value)}`);
  return Math.round(value);
}

class DoltliteReader implements ContentReader {
  private active = true;

  constructor(protected readonly stmt: StatementCache) {}

  /** Ends this view: any later call is misuse. */
  finish(): void {
    this.active = false;
  }

  protected check(): void {
    if (!this.active) throw new TypeError("this board transaction has ended; use the one passed to the current callback");
  }

  boardInfo(): { boardId: string; createdAt: number } {
    this.check();
    const row = this.stmt("SELECT board_id, created_at FROM board WHERE id = 1").get() as { board_id: string; created_at: number };
    return { boardId: row.board_id, createdAt: row.created_at };
  }

  getCard(cardId: string): StoredCard | null {
    this.check();
    const row = this.stmt(`SELECT ${CARD_COLUMNS} FROM cards WHERE card_id = ? AND deleted_at IS NULL`).get(cardId) as CardRow | undefined;
    return row ? toCard(row, this.dependenciesOf(row.card_id)) : null;
  }

  findCardByNumber(n: number): StoredCard | null {
    this.check();
    const row = this.stmt(`SELECT ${CARD_COLUMNS} FROM cards WHERE number = ? AND deleted_at IS NULL`).get(n) as CardRow | undefined;
    return row ? toCard(row, this.dependenciesOf(row.card_id)) : null;
  }

  findCardByLegacyId(legacyId: string): StoredCard | null {
    this.check();
    const row = this.stmt(`SELECT ${CARD_COLUMNS} FROM cards WHERE legacy_id = ? AND deleted_at IS NULL`).get(legacyId) as CardRow | undefined;
    return row ? toCard(row, this.dependenciesOf(row.card_id)) : null;
  }

  listCards(filter: { stage?: string; status?: CardStatus; includeArchived?: boolean } = {}): StoredCard[] {
    this.check();
    const rows = this.stmt(
      `SELECT ${CARD_COLUMNS} FROM cards
        WHERE deleted_at IS NULL
          AND (@stage IS NULL OR stage = @stage)
          AND (@status IS NULL OR status = @status)
          AND (@includeArchived = 1 OR archived_at IS NULL)
        ORDER BY stage, position, number`,
    ).all({
      stage: filter.stage ?? null,
      status: filter.status ?? null,
      includeArchived: filter.includeArchived ? 1 : 0,
    }) as CardRow[];
    const deps = new Map<string, string[]>();
    for (const edge of this.stmt("SELECT card_id, depends_on FROM card_deps ORDER BY card_id, depends_on").all() as {
      card_id: string;
      depends_on: string;
    }[]) {
      const list = deps.get(edge.card_id);
      if (list) list.push(edge.depends_on);
      else deps.set(edge.card_id, [edge.depends_on]);
    }
    return rows.map((row) => toCard(row, deps.get(row.card_id) ?? []));
  }

  getFields(cardId: string): CardField[] {
    this.check();
    return this.stmt("SELECT name, type, value FROM card_fields WHERE card_id = ? ORDER BY name").all(cardId) as {
      name: string;
      type: FieldType;
      value: string | null;
    }[];
  }

  listDependencies(cardId: string): string[] {
    this.check();
    return this.dependenciesOf(cardId);
  }

  listDependents(cardId: string): string[] {
    this.check();
    return (this.stmt("SELECT card_id FROM card_deps WHERE depends_on = ? ORDER BY card_id").all(cardId) as { card_id: string }[]).map(
      (r) => r.card_id,
    );
  }

  listReports(cardId: string, filter: { stage?: string } = {}): Report[] {
    this.check();
    const rows = this.stmt(
      `SELECT ${REPORT_COLUMNS} FROM reports WHERE card_id = @cardId AND (@stage IS NULL OR stage = @stage) ORDER BY at, report_id`,
    ).all({ cardId, stage: filter.stage ?? null }) as ReportRow[];
    return rows.map(toReport);
  }

  listDeliverables(
    cardId: string,
    filter: { kind?: string; producedBy?: string; includeSuperseded?: boolean } = {},
  ): Deliverable[] {
    this.check();
    const rows = this.stmt(
      `SELECT ${DELIVERABLE_COLUMNS} FROM deliverables
        WHERE card_id = @cardId AND (@kind IS NULL OR kind = @kind) AND (@producedBy IS NULL OR produced_by = @producedBy)
          AND (@includeSuperseded = 1 OR superseded_at IS NULL)
        ORDER BY at, deliverable_id`,
    ).all({
      cardId,
      kind: filter.kind ?? null,
      producedBy: filter.producedBy ?? null,
      includeSuperseded: filter.includeSuperseded ? 1 : 0,
    }) as DeliverableRow[];
    return rows.map(toDeliverable);
  }

  listStageNotes(cardId: string, filter: { stage?: string } = {}): StageNote[] {
    this.check();
    const rows = this.stmt(
      `SELECT ${NOTE_COLUMNS} FROM card_stage_notes
        WHERE card_id = @cardId AND (@stage IS NULL OR stage = @stage)
        ORDER BY stage, origin_stage`,
    ).all({ cardId, stage: filter.stage ?? null }) as NoteRow[];
    return rows.map(toNote);
  }

  listTransitions(cardId: string): Transition[] {
    this.check();
    const rows = this.stmt(`SELECT ${TRANSITION_COLUMNS} FROM transitions WHERE card_id = ? ORDER BY at, transition_id`).all(
      cardId,
    ) as TransitionRow[];
    return rows.map(toTransition);
  }

  listEvents(filter: { after?: string; cardId?: string; needsHuman?: boolean; limit?: number; kinds?: readonly string[] } = {}): BoardEvent[] {
    this.check();
    if (filter.limit !== undefined && (!Number.isSafeInteger(filter.limit) || filter.limit < 0)) {
      throw new TypeError(`listEvents limit must be a non-negative integer, got ${filter.limit}`);
    }
    const kinds = filter.kinds;
    if (kinds !== undefined && (!Array.isArray(kinds) || kinds.some((k) => typeof k !== "string"))) {
      throw new TypeError("listEvents kinds must be a list of event kinds");
    }
    if (kinds !== undefined && kinds.length === 0) return [];
    // One named parameter per kind, so the statement is cached per kind count.
    const kindParams = kinds === undefined ? {} : Object.fromEntries(kinds.map((k, i) => [`kind${i}`, k]));
    const kindClause = kinds === undefined ? "" : `AND kind IN (${kinds.map((_, i) => `@kind${i}`).join(", ")})`;
    const rows = this.stmt(
      `SELECT ${EVENT_COLUMNS} FROM events
        WHERE (@after IS NULL OR event_id > @after)
          AND (@cardId IS NULL OR card_id = @cardId)
          AND (@needsHuman IS NULL OR needs_human = @needsHuman)
          ${kindClause}
        ORDER BY event_id
        LIMIT @limit`,
    ).all({
      after: filter.after ?? null,
      cardId: filter.cardId ?? null,
      needsHuman: filter.needsHuman === undefined ? null : filter.needsHuman ? 1 : 0,
      limit: filter.limit ?? -1,
      ...kindParams,
    }) as EventRow[];
    return rows.map(toEvent);
  }

  listEventsAt(hash: string, filter: { cardId?: string } = {}): BoardEvent[] {
    this.check();
    // Naming the columns leaves out dolt_history's commit_hash, committer and commit_date.
    const rows = this.stmt(
      `SELECT ${EVENT_COLUMNS} FROM dolt_history_events
        WHERE commit_hash = @at AND (@cardId IS NULL OR card_id = @cardId)
        ORDER BY event_id`,
    ).all({ at: hash, cardId: filter.cardId ?? null }) as EventRow[];
    return rows.map(toEvent);
  }

  cardNumbers(at: string | null): { cardId: string; number: number }[] {
    if (at === null) this.check();
    else this.check();
    const rows = (
      at === null
        ? this.stmt("SELECT card_id, number FROM cards ORDER BY number").all()
        : this.stmt("SELECT card_id, number FROM dolt_history_cards WHERE commit_hash = @at ORDER BY number").all({ at })
    ) as { card_id: string; number: number }[];
    return rows.map((r) => ({ cardId: r.card_id, number: r.number }));
  }

  getUnknownKeys(cardId: string): string | null {
    this.check();
    return pluck<string>(this.stmt("SELECT toml FROM card_unknown_keys WHERE card_id = ?").get(cardId)) ?? null;
  }

  listNeedsHuman(filter: { cardId?: string } = {}): NeedsHumanEntry[] {
    this.check();
    return readNeedsHuman(this.stmt, filter.cardId ?? null);
  }

  deletedCard(cardId: string): { number: number; deletedAt: number } | null {
    this.check();
    const row = this.stmt("SELECT number, deleted_at FROM cards WHERE card_id = ? AND deleted_at IS NOT NULL").get(cardId) as
      | { number: number; deleted_at: number }
      | undefined;
    return row ? { number: row.number, deletedAt: row.deleted_at } : null;
  }

  findDeletedCardByNumber(n: number): { cardId: string; number: number; deletedAt: number } | null {
    this.check();
    const row = this.stmt("SELECT card_id, number, deleted_at FROM cards WHERE number = ? AND deleted_at IS NOT NULL").get(n) as
      | { card_id: string; number: number; deleted_at: number }
      | undefined;
    return row ? { cardId: row.card_id, number: row.number, deletedAt: row.deleted_at } : null;
  }

  listRunProfiles(filter: { address: string; capsuleKey: string; limit?: number }): RunProfile[] {
    this.check();
    const rows = this.stmt(
      `SELECT ${PROFILE_COLUMNS} FROM run_profiles WHERE address = @address AND capsule_key = @capsuleKey
        ORDER BY ended_at DESC, profile_id DESC LIMIT @limit`,
    ).all({ address: filter.address, capsuleKey: filter.capsuleKey, limit: filter.limit ?? -1 }) as ProfileRow[];
    return rows.map(toProfile);
  }

  listAllRunProfiles(filter: { address?: string } = {}): RunProfile[] {
    this.check();
    const rows = this.stmt(
      `SELECT ${PROFILE_COLUMNS} FROM run_profiles WHERE (@address IS NULL OR address = @address) ORDER BY ended_at DESC, profile_id DESC`,
    ).all({ address: filter.address ?? null }) as ProfileRow[];
    return rows.map(toProfile);
  }

  private log(limit?: number): BoardLogEntry[] {
    return (this.stmt(LOG_SQL).all({ limit: limit ?? -1 }) as LogRow[]).map(toLogEntry);
  }

  listCommits(filter: { cardId?: string; limit?: number } = {}): BoardLogEntry[] {
    this.check();
    const { cardId, limit } = filter;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new TypeError(`listCommits limit must be a non-negative integer, got ${limit}`);
    }
    if (cardId === undefined) return this.log(limit);
    const touched = new Set((this.stmt(TOUCHED_SQL).all({ cardId }) as { hash: string }[]).map((r) => r.hash));
    const commits = this.log().filter((entry) => touched.has(entry.hash));
    return limit === undefined ? commits : commits.slice(0, limit);
  }

  resolveCommit(ref: string): CommitLookup {
    this.check();
    const log = this.log();
    const match = matchCommitPrefix(
      log.map((entry) => entry.hash),
      ref,
    );
    if (match.kind !== "found") return match;
    return { kind: "found", entry: log.find((entry) => entry.hash === match.hash)! };
  }

  parentCommit(hash: string): string | null {
    this.check();
    const row = this.stmt(PARENT_SQL).get({ hash }) as { parent_hash: string | null } | undefined;
    if (row === undefined) throw new BoardNotFoundError("commit", hash);
    return row.parent_hash ?? null;
  }

  hasUncommitted(filter: { cardId?: string } = {}): boolean {
    this.check();
    const pending = new Set((this.stmt(PENDING_TABLES_SQL).all() as { table_name: string }[]).map((r) => r.table_name));
    if (filter.cardId === undefined) return pending.size > 0;
    const tables = CARD_TABLES.filter((t) => pending.has(t));
    if (tables.length === 0) return false;
    const sql = tables
      .map((t) => `SELECT 1 AS hit FROM dolt_diff_${t} WHERE to_commit = 'WORKING' AND (to_card_id = @cardId OR from_card_id = @cardId)`)
      .join(" UNION ALL ");
    return this.stmt(sql).get({ cardId: filter.cardId }) !== undefined;
  }

  cardSnapshot(cardId: string, at: string | null): CardSnapshot | null {
    this.check();
    // One shape for both: the live table, or its rows as commit `at` held them.
    // Naming the columns leaves out dolt_history's commit_hash, committer and
    // commit_date, so the rows map as the live reads' do.
    const from = (table: string) =>
      at === null ? `${table} WHERE card_id = @cardId` : `dolt_history_${table} WHERE commit_hash = @at AND card_id = @cardId`;
    const params = (id: string) => (at === null ? { cardId: id } : { cardId: id, at });
    const cardOf = (id: string): { card: StoredCard; deletedAt: number | null } | null => {
      const row = this.stmt(`SELECT ${CARD_COLUMNS}, deleted_at FROM ${from("cards")}`).get(params(id)) as
        | (CardRow & { deleted_at: number | null })
        | undefined;
      if (row === undefined) return null;
      const deps = (this.stmt(`SELECT depends_on FROM ${from("card_deps")} ORDER BY depends_on`).all(params(id)) as { depends_on: string }[]).map(
        (r) => r.depends_on,
      );
      return { card: toCard(row, deps), deletedAt: row.deleted_at };
    };
    const own = cardOf(cardId);
    if (own === null) return null;
    const p = params(cardId);
    const dependencies = own.card.dependsOn
      .map((id) => cardOf(id)?.card)
      .filter((dep): dep is StoredCard => dep !== undefined)
      .sort((a, b) => a.number - b.number);
    const [open] = (this.stmt(`SELECT ${NEEDS_HUMAN_COLUMNS} FROM ${from("needs_human")} ORDER BY since_event_id`).all(p) as NeedsHumanRow[]).map(
      toEntry,
    );
    const lastReport = this.stmt(`SELECT ${REPORT_COLUMNS} FROM ${from("reports")} ORDER BY at DESC, report_id DESC LIMIT 1`).get(p) as
      | ReportRow
      | undefined;
    return {
      card: own.card,
      deletedAt: own.deletedAt,
      fields: this.stmt(`SELECT name, type, value FROM ${from("card_fields")} ORDER BY name`).all(p) as CardField[],
      dependencies,
      deliverables: (this.stmt(`SELECT ${DELIVERABLE_COLUMNS} FROM ${from("deliverables")} ORDER BY at, deliverable_id`).all(p) as DeliverableRow[]).map(
        toDeliverable,
      ),
      notes: (this.stmt(`SELECT ${NOTE_COLUMNS} FROM ${from("card_stage_notes")} ORDER BY stage, origin_stage`).all(p) as NoteRow[]).map(toNote),
      open: open ?? null,
      transitions: (this.stmt(`SELECT ${TRANSITION_COLUMNS} FROM ${from("transitions")} ORDER BY at, transition_id`).all(p) as TransitionRow[]).map(
        toTransition,
      ),
      lastReport: lastReport === undefined ? null : toReport(lastReport),
      recentEvents: (
        this.stmt(`SELECT ${EVENT_COLUMNS} FROM ${from("events")} ORDER BY event_id DESC LIMIT ${SNAPSHOT_EVENTS}`).all(p) as EventRow[]
      )
        .map(toEvent)
        .reverse(),
    };
  }

  protected dependenciesOf(cardId: string): string[] {
    return (this.stmt("SELECT depends_on FROM card_deps WHERE card_id = ? ORDER BY depends_on").all(cardId) as { depends_on: string }[]).map(
      (r) => r.depends_on,
    );
  }
}

type ClearCause = "status" | "stage" | "archived" | "deleted";

class DoltliteTx extends DoltliteReader implements ContentTx {
  /** Cards this write raised needs_human on: a state change in the same write clears nothing of theirs. */
  private readonly raised = new Set<string>();
  /** Cards this write set `stalled`; each must hold an open item at COMMIT (spec §9). */
  private readonly stalled = new Set<string>();

  constructor(
    stmt: StatementCache,
    private readonly db: DoltliteDatabase,
    private readonly at: number,
    /** What this attempt changed, for its commit message. */
    readonly journal: ChangeJournal,
    /** Stamped on every event this write appends: the store's history actor and reason. */
    private readonly stamp: { actor: string; reason: string | null },
  ) {
    super(stmt);
  }

  now(): number {
    this.check();
    return this.at;
  }

  private requireCard(cardId: string): StoredCard {
    const card = this.getCard(cardId);
    if (!card) throw new BoardNotFoundError("card", cardId);
    return card;
  }

  /** `requireCard`, recording the card as changed by this write. */
  private changeCard(cardId: string): StoredCard {
    const card = this.requireCard(cardId);
    this.journal.touch(cardId, card.number);
    return card;
  }

  /** The card left the state that raised its open item: close the item, saying why. */
  private autoClear(cardId: string, cause: ClearCause, from: string | null, to: string | null): void {
    if (this.raised.has(cardId)) return;
    const [open] = readNeedsHuman(this.stmt, cardId);
    if (open === undefined) return;
    this.appendEvent({
      cardId,
      kind: "needs-human-cleared",
      payload: { cause, from, to, raisedEventId: open.eventId },
      needsHuman: false,
    });
  }

  /** @internal Called by the store right before COMMIT. */
  beforeCommit(): void {
    for (const cardId of this.stalled) {
      if (readNeedsHuman(this.stmt, cardId).length > 0) continue;
      const number = this.getCard(cardId)?.number ?? cardId;
      throw new BoardConstraintError(
        "needs-human",
        "",
        `card ${number} was set stalled with no needs_human reason in the same write`,
        null,
      );
    }
  }

  /** @internal Replaces the projection with the fold of every event. */
  rebuildNeedsHuman(): { before: NeedsHumanEntry[]; after: NeedsHumanEntry[] } {
    this.check();
    const before = readNeedsHuman(this.stmt, null);
    return { before, after: rebuildNeedsHumanRows(this.stmt) };
  }

  // A row's id orders it among rows written at the same time: doltlite's rowid
  // on a table keyed by text is a hash of the key, not the order of insertion.
  // The write lock is held, so the largest id read here is the largest anywhere.
  private orderedId(table: "reports" | "deliverables" | "transitions", column: string): string {
    const largest = pluck<string | null>(this.stmt(`SELECT MAX(${column}) AS largest FROM ${table}`).get()) ?? null;
    const id = newId(null, this.at);
    return largest !== null && id <= largest && isV7Hex(largest) ? nextIdAfter(largest) : id;
  }

  private touch(cardId: string): void {
    this.stmt("UPDATE cards SET updated_at = ? WHERE card_id = ?").run(this.at, cardId);
  }

  private touchChanged(card: StoredCard): void {
    this.touch(card.cardId);
    this.journal.touch(card.cardId, card.number);
  }

  private nextPosition(stage: string, exceptCardId: string | null): number {
    const max = pluck<number | null>(this.stmt("SELECT MAX(position) AS max FROM cards WHERE stage = ? AND card_id IS NOT ?").get(stage, exceptCardId)) ?? null;
    return (max ?? 0) + POSITION_STEP;
  }

  createCard(input: NewCard): StoredCard {
    this.check();
    if (input.cardId !== undefined && (typeof input.cardId !== "string" || !CARD_ID_PATTERN.test(input.cardId))) {
      throw new TypeError(`cardId must be "crd_" followed by a UUID v7 in simple form, got ${JSON.stringify(input.cardId)}`);
    }
    const cardId = input.cardId ?? newId("crd", this.at);
    const board = this.stmt("SELECT board_id, next_number FROM board WHERE id = 1").get() as {
      board_id: string;
      next_number: number;
    };
    this.stmt(
      `INSERT INTO cards (${CARD_COLUMNS})
       VALUES (@cardId, @boardId, @number, @title, @stage, @status, @position, @epic, @legacyId, NULL, @now, @now, NULL)`,
    ).run({
      cardId,
      boardId: board.board_id,
      number: board.next_number,
      title: input.title,
      stage: input.stage,
      status: input.status ?? "idle",
      position: input.position ?? this.nextPosition(input.stage, null),
      epic: input.epic ?? null,
      legacyId: input.legacyId ?? null,
      now: this.at,
    });
    this.stmt("UPDATE board SET next_number = next_number + 1 WHERE id = 1").run();
    this.journal.event({ cardId, number: board.next_number }, "card-created");
    if (input.status === "stalled") this.stalled.add(cardId);
    const dependsOn = [...new Set(input.dependsOn ?? [])];
    if (dependsOn.length > 0) {
      // Edges may point at cards created later in the same batch, so their
      // foreign keys are checked at COMMIT; an unknown id fails the whole write.
      this.db.exec("PRAGMA defer_foreign_keys = ON");
      const insert = this.stmt("INSERT INTO card_deps (card_id, depends_on) VALUES (?, ?) ON CONFLICT DO NOTHING");
      for (const dep of dependsOn) insert.run(cardId, dep);
    }
    return this.requireCard(cardId);
  }

  updateCard(cardId: string, patch: { title?: string; epic?: string | null; legacyId?: string | null }): StoredCard {
    this.check();
    const card = this.changeCard(cardId);
    this.stmt("UPDATE cards SET title = @title, epic = @epic, legacy_id = @legacyId, updated_at = @now WHERE card_id = @cardId").run({
      cardId,
      title: patch.title !== undefined ? patch.title : card.title,
      epic: patch.epic !== undefined ? patch.epic : card.epic,
      legacyId: patch.legacyId !== undefined ? patch.legacyId : card.legacyId,
      now: this.at,
    });
    return this.requireCard(cardId);
  }

  setCardTouches(cardId: string, touches: readonly string[]): boolean {
    this.check();
    const card = this.requireCard(cardId);
    const next = [...new Set(touches)].sort();
    if (next.length === card.touches.length && next.every((e, i) => e === card.touches[i])) return false;
    this.stmt("UPDATE cards SET touches = ? WHERE card_id = ?").run(storedTouches(next), cardId);
    this.touchChanged(card);
    this.journal.note(card, next.length === 0 ? "touches cleared" : `touches set to ${touchesText(next, 5)}`);
    return true;
  }

  moveCard(cardId: string, to: { stage: string; position?: number }): StoredCard {
    this.check();
    const before = this.changeCard(cardId);
    this.stmt("UPDATE cards SET stage = @stage, position = @position, updated_at = @now WHERE card_id = @cardId").run({
      cardId,
      stage: to.stage,
      position: to.position ?? this.nextPosition(to.stage, cardId),
      now: this.at,
    });
    if (to.stage !== before.stage) this.autoClear(cardId, "stage", before.stage, to.stage);
    return this.requireCard(cardId);
  }

  setCardStatus(cardId: string, status: CardStatus): StoredCard {
    this.check();
    const before = this.changeCard(cardId);
    this.stmt("UPDATE cards SET status = ?, updated_at = ? WHERE card_id = ?").run(status, this.at, cardId);
    if (status !== before.status) {
      if (status === "stalled") this.stalled.add(cardId);
      this.autoClear(cardId, "status", before.status, status);
    }
    return this.requireCard(cardId);
  }

  archiveCard(cardId: string): StoredCard {
    this.check();
    const card = this.requireCard(cardId);
    if (card.archivedAt !== null) return card;
    this.journal.touch(cardId, card.number);
    this.stmt("UPDATE cards SET archived_at = ?, updated_at = ? WHERE card_id = ?").run(this.at, this.at, cardId);
    this.autoClear(cardId, "archived", null, null);
    return this.requireCard(cardId);
  }

  setField(cardId: string, field: { name: string; type: FieldType; value: string | null }): void {
    this.check();
    this.changeCard(cardId);
    this.stmt(
      `INSERT INTO card_fields (card_id, name, type, value) VALUES (?, ?, ?, ?)
       ON CONFLICT (card_id, name) DO UPDATE SET type = excluded.type, value = excluded.value`,
    ).run(cardId, field.name, field.type, field.value);
    this.touch(cardId);
  }

  deleteField(cardId: string, name: string): boolean {
    this.check();
    const card = this.requireCard(cardId);
    const removed = changesOf(this.stmt("DELETE FROM card_fields WHERE card_id = ? AND name = ?").run(cardId, name)) > 0;
    if (removed) this.touchChanged(card);
    return removed;
  }

  addDependency(cardId: string, dependsOn: string): void {
    this.check();
    const card = this.requireCard(cardId);
    const added =
      changesOf(this.stmt("INSERT INTO card_deps (card_id, depends_on) VALUES (?, ?) ON CONFLICT DO NOTHING").run(cardId, dependsOn)) > 0;
    if (added) this.touchChanged(card);
  }

  removeDependency(cardId: string, dependsOn: string): boolean {
    this.check();
    const card = this.requireCard(cardId);
    const removed =
      changesOf(this.stmt("DELETE FROM card_deps WHERE card_id = ? AND depends_on = ?").run(cardId, dependsOn)) > 0;
    if (removed) this.touchChanged(card);
    return removed;
  }

  setUnknownKeys(cardId: string, toml: string | null): void {
    this.check();
    const card = this.requireCard(cardId);
    if (this.getUnknownKeys(cardId) === toml) return;
    this.journal.touch(cardId, card.number);
    if (toml === null) {
      this.stmt("DELETE FROM card_unknown_keys WHERE card_id = ?").run(cardId);
    } else {
      this.stmt(
        `INSERT INTO card_unknown_keys (card_id, toml) VALUES (?, ?)
         ON CONFLICT (card_id) DO UPDATE SET toml = excluded.toml`,
      ).run(cardId, toml);
    }
    this.touch(cardId);
  }

  deleteCard(cardId: string, opts: { actor: string }): void {
    this.check();
    if (typeof opts?.actor !== "string" || opts.actor.trim() === "") throw new TypeError("deleteCard needs an actor");
    const card = this.changeCard(cardId);
    const [open] = readNeedsHuman(this.stmt, cardId);
    if (open !== undefined) {
      this.appendEvent({
        cardId,
        kind: "needs-human-cleared",
        payload: { cause: "deleted" satisfies ClearCause, from: card.stage, to: null, raisedEventId: open.eventId },
        needsHuman: false,
      });
    }
    const dependents = this.listDependents(cardId);
    this.stmt("DELETE FROM card_fields WHERE card_id = ?").run(cardId);
    this.stmt("DELETE FROM card_deps WHERE card_id = ? OR depends_on = ?").run(cardId, cardId);
    for (const dependent of dependents) {
      this.touch(dependent);
      const number = this.getCard(dependent)?.number;
      if (number !== undefined) this.journal.touch(dependent, number);
    }
    this.stmt("DELETE FROM deliverables WHERE card_id = ?").run(cardId);
    this.stmt("DELETE FROM card_stage_notes WHERE card_id = ?").run(cardId);
    this.stmt("DELETE FROM card_unknown_keys WHERE card_id = ?").run(cardId);
    this.appendEvent({
      cardId,
      kind: "card-deleted",
      payload: { actor: opts.actor, number: card.number, title: card.title, legacyId: card.legacyId, dependents },
      needsHuman: false,
    });
    this.stmt("UPDATE cards SET legacy_id = NULL, deleted_at = @now, updated_at = @now WHERE card_id = @cardId").run({
      cardId,
      now: this.at,
    });
    this.stalled.delete(cardId);
    this.raised.delete(cardId);
  }

  recordReport(input: NewReport): Report {
    this.check();
    this.changeCard(input.cardId);
    const row = this.stmt(
      `INSERT INTO reports (${REPORT_COLUMNS})
       VALUES (@reportId, @cardId, @stage, @sessionId, @formationId, @scriptId, @outcome, @summary, @extra, @track, @visit, @now)
       RETURNING ${REPORT_COLUMNS}`,
    ).get({
      reportId: this.orderedId("reports", "report_id"),
      cardId: input.cardId,
      stage: input.stage,
      sessionId: input.sessionId ?? null,
      formationId: input.formationId ?? null,
      scriptId: input.scriptId ?? null,
      outcome: input.outcome,
      summary: input.summary ?? null,
      extra: toJson(input.extra),
      track: input.track ?? null,
      visit: input.visit ?? null,
      now: this.at,
    }) as ReportRow;
    return toReport(row);
  }

  addDeliverable(input: NewDeliverable): Deliverable {
    this.check();
    this.changeCard(input.cardId);
    const row = this.stmt(
      `INSERT INTO deliverables (${DELIVERABLE_COLUMNS})
       VALUES (@deliverableId, @cardId, @name, @kind, @uri, @producedBy, @reportId, @now, NULL, NULL,
               @sha256, @size, @contentNote, @gitBlob, @gitCommit, @commitNote)
       RETURNING ${DELIVERABLE_COLUMNS}`,
    ).get({
      deliverableId: this.orderedId("deliverables", "deliverable_id"),
      cardId: input.cardId,
      name: input.name,
      kind: input.kind,
      uri: input.uri,
      producedBy: input.producedBy,
      reportId: input.reportId,
      now: this.at,
      sha256: input.content?.sha256 ?? null,
      size: input.content?.size ?? null,
      contentNote: input.content?.contentNote ?? null,
      gitBlob: input.content?.gitBlob ?? null,
      gitCommit: input.content?.gitCommit ?? null,
      commitNote: input.content?.commitNote ?? null,
    }) as DeliverableRow;
    return toDeliverable(row);
  }

  clearDeliverables(cardId: string, producedBy: readonly string[]): number {
    this.check();
    this.changeCard(cardId);
    if (producedBy.length === 0) return 0;
    return changesOf(
      this.stmt("DELETE FROM deliverables WHERE card_id = ? AND produced_by IN (SELECT value FROM json_each(?))").run(
        cardId,
        JSON.stringify(producedBy),
      ),
    );
  }

  removeDeliverables(cardId: string, deliverableIds: readonly string[]): number {
    this.check();
    this.changeCard(cardId);
    if (deliverableIds.length === 0) return 0;
    return changesOf(
      this.stmt("DELETE FROM deliverables WHERE card_id = ? AND deliverable_id IN (SELECT value FROM json_each(?))").run(
        cardId,
        JSON.stringify(deliverableIds),
      ),
    );
  }

  supersedeDeliverables(cardId: string, producedBy: readonly string[], transitionId: string): number {
    this.check();
    this.changeCard(cardId);
    if (producedBy.length === 0) return 0;
    return changesOf(
      this.stmt(
        `UPDATE deliverables SET superseded_at = @now, superseded_by = @transitionId
          WHERE card_id = @cardId AND produced_by IN (SELECT value FROM json_each(@producedBy)) AND superseded_at IS NULL`,
      ).run({ cardId, producedBy: JSON.stringify(producedBy), transitionId, now: this.at }),
    );
  }

  putStageNote(input: NewStageNote): StageNote {
    this.check();
    this.changeCard(input.cardId);
    const row = this.stmt(
      `INSERT INTO card_stage_notes (${NOTE_COLUMNS}) VALUES (@cardId, @stage, @originStage, @body, @now)
       ON CONFLICT (card_id, stage, origin_stage) DO UPDATE SET body = excluded.body, at = excluded.at
       RETURNING ${NOTE_COLUMNS}`,
    ).get({ cardId: input.cardId, stage: input.stage, originStage: input.originStage, body: input.body, now: this.at }) as NoteRow;
    return toNote(row);
  }

  clearStageNotes(cardId: string, filter: { stage?: string; originStage?: string } = {}): number {
    this.check();
    this.changeCard(cardId);
    return changesOf(
      this.stmt(
        `DELETE FROM card_stage_notes
          WHERE card_id = @cardId AND (@stage IS NULL OR stage = @stage) AND (@originStage IS NULL OR origin_stage = @originStage)`,
      ).run({ cardId, stage: filter.stage ?? null, originStage: filter.originStage ?? null }),
    );
  }

  recordRunProfile(input: NewRunProfile): RunProfile {
    this.check();
    const memoryPeakBytes = optionalCount(input.memoryPeakBytes, "memoryPeakBytes");
    const row = this.stmt(
      `INSERT INTO run_profiles (${PROFILE_COLUMNS})
       VALUES (@profileId, @cardId, @stage, @address, @capsuleKey, @runId, @fence, @startedAt, @endedAt, @memoryPeakBytes, @cpuUsec, @rampMs, @unmeasured, @wholeScope, @peakCoresMilli, @leftOutProcesses, @leftOutBytes, @resourcesUsed)
       RETURNING ${PROFILE_COLUMNS}`,
    ).get({
      profileId: newId("prf", this.at),
      cardId: input.cardId,
      stage: input.stage,
      address: input.address,
      capsuleKey: input.capsuleKey,
      runId: input.runId,
      fence: input.fence,
      startedAt: Math.round(input.startedAt),
      endedAt: Math.round(input.endedAt),
      memoryPeakBytes,
      cpuUsec: optionalCount(input.cpuUsec, "cpuUsec"),
      rampMs: optionalCount(input.rampMs, "rampMs"),
      unmeasured: input.unmeasured,
      wholeScope: input.wholeScope === true ? 1 : input.wholeScope === false ? 0 : null,
      peakCoresMilli: optionalCount(input.peakCoresMilli, "peakCoresMilli"),
      leftOutProcesses: optionalCount(input.leftOutProcesses, "leftOutProcesses"),
      leftOutBytes: optionalCount(input.leftOutBytes, "leftOutBytes"),
      resourcesUsed: (input.resourcesUsed ?? null) === null ? null : JSON.stringify(input.resourcesUsed),
    }) as ProfileRow;
    return toProfile(row);
  }

  recordTransition(input: NewTransition): Transition {
    this.check();
    const card = this.changeCard(input.cardId);
    const row = this.stmt(
      `INSERT INTO transitions (${TRANSITION_COLUMNS})
       VALUES (@transitionId, @cardId, @fromStage, @fromTrack, @toStage, @toTrack, @outcome, @exit, @reportId,
               @sessionId, @formationId, @scriptId, @resultSummary, @actor, @now, @chosenBy, @reportOutcome)
       RETURNING ${TRANSITION_COLUMNS}`,
    ).get({
      transitionId: this.orderedId("transitions", "transition_id"),
      cardId: input.cardId,
      fromStage: input.fromStage,
      fromTrack: input.fromTrack ?? null,
      toStage: input.toStage,
      toTrack: input.toTrack ?? null,
      outcome: input.outcome,
      exit: input.exit ?? null,
      chosenBy: input.chosenBy ?? null,
      reportId: input.reportId ?? null,
      reportOutcome: input.reportOutcome ?? null,
      sessionId: input.sessionId ?? null,
      formationId: input.formationId ?? null,
      scriptId: input.scriptId ?? null,
      resultSummary: input.resultSummary ?? null,
      actor: input.actor,
      now: this.at,
    }) as TransitionRow;
    this.journal.transition(card, {
      fromStage: row.from_stage,
      fromTrack: row.from_track,
      toStage: row.to_stage,
      toTrack: row.to_track,
    });
    return toTransition(row);
  }

  appendEvent(input: NewEvent): BoardEvent {
    this.check();
    const { reason } = assertNewEvent(input);
    const cardId = input.cardId ?? null;
    const card = cardId === null ? null : this.requireCard(cardId);
    const boardId = pluck<string>(this.stmt("SELECT board_id FROM board WHERE id = 1").get())!;
    // The write lock is held, so the largest id read here is the largest
    // committed anywhere: ids increase in commit order across processes, and
    // when the clock runs backwards.
    const largest = pluck<string | null>(this.stmt("SELECT MAX(event_id) AS largest FROM events").get()) ?? null;
    let eventId = newId("evt", this.at);
    if (largest !== null && eventId <= largest) eventId = nextIdAfter(largest);
    const row = this.stmt(
      `INSERT INTO events (${EVENT_COLUMNS})
       VALUES (@eventId, @boardId, @cardId, @kind, @name, @payload, @needsHuman, @reason, @now, @actor, @actorReason)
       RETURNING ${EVENT_COLUMNS}`,
    ).get({
      eventId,
      boardId,
      cardId,
      kind: input.kind,
      name: input.name ?? null,
      payload: toJson(input.payload),
      needsHuman: input.needsHuman ? 1 : 0,
      reason,
      now: this.at,
      actor: this.stamp.actor,
      actorReason: this.stamp.reason,
    }) as EventRow;
    const event = toEvent(row);
    this.journal.event(card, event.kind, event.name);
    stepNeedsHuman(this.stmt, event);
    if (event.needsHuman && cardId !== null) this.raised.add(cardId);
    return event;
  }
}

interface DoltliteContentStoreOptions {
  db: DoltliteDatabase;
  file: string;
  clock: () => number;
  busy: BusyPolicy;
  onBusyRetry?: (attempt: number, err: unknown) => void;
  /** How writes commit; default each write in its own commit as `write (nexus transit)`. */
  history?: BoardHistory;
  /**
   * Asked before every write and again inside the write's transaction, after BEGIN
   * IMMEDIATE: an error refuses the write with nothing written. The board passes its
   * moved-out marker check (./movedOut.ts), so a writer that waited on the write lock
   * while the marker was written still refuses.
   */
  writeRefusal?: () => BoardError | null;
}

const STATUS_SQL = "SELECT count(*) AS n FROM dolt_status";
const TOTAL_CHANGES_SQL = "SELECT total_changes() AS n";
const COMMIT_SQL = "SELECT dolt_commit('-A', '-m', ?, '--author', ?) AS hash";
const GC_RESULT = /^(\d+) chunks removed, (\d+) chunks kept$/;

/**
 * ContentStore on doltlite.
 * Owns `db` and closes it.
 *
 * Every write is one SQLite transaction under `BEGIN IMMEDIATE`. In
 * `each-write` history, a write that changed content ends in a doltlite commit
 * as its last statement: that commit is a commit point that persists the write
 * and lets go of the write lock, so nothing runs after it. In `deferred`
 * history, writes land in the working set and `commitPending` commits them all
 * at once, as a tick does at its end.
 */
export class DoltliteContentStore implements ContentStore {
  private readonly db: DoltliteDatabase;
  private readonly file: string;
  private readonly clock: () => number;
  private readonly busy: BusyPolicy;
  private readonly onBusyRetry?: (attempt: number, err: unknown) => void;
  private readonly history: BoardHistory;
  private readonly author: string;
  private readonly writeRefusal: () => BoardError | null;
  private readonly statements = new Map<string, DoltliteStatement>();
  private readonly primaryKeys = new Map<string, readonly string[] | null>();
  /** Deferred history: what the writes since the last commit changed. */
  private readonly pending = new ChangeJournal();
  private readonly queue: WriterQueue;
  private closing: Promise<void> | null = null;

  constructor(options: DoltliteContentStoreOptions) {
    this.db = options.db;
    this.file = options.file;
    this.clock = options.clock;
    this.busy = options.busy;
    this.onBusyRetry = options.onBusyRetry;
    const history = options.history ?? DEFAULT_BOARD_HISTORY;
    this.history = { ...history, reason: history.reason ?? null };
    this.author = commitAuthor(this.history.actor);
    this.writeRefusal = options.writeRefusal ?? (() => null);
    this.queue = WriterQueue.acquire(options.file);
  }

  private readonly stmt: StatementCache = (sql) => {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = requireNamedParameters(this.db.prepare(sql), sql);
      this.statements.set(sql, statement);
    }
    return statement;
  };

  // doltlite names a duplicate primary key as a UNIQUE failure; the table's
  // primary-key columns tell the two apart.
  private readonly primaryKeyOf = (table: string): readonly string[] | null => {
    if (!this.primaryKeys.has(table)) {
      let pk: string[] | null = null;
      try {
        const cols = this.db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all() as { name: string; pk: number }[];
        const keyed = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
        pk = keyed.length > 0 ? keyed.map((c) => c.name) : null;
      } catch {
        pk = null;
      }
      this.primaryKeys.set(table, pk);
    }
    return this.primaryKeys.get(table) ?? null;
  };

  private mapError(err: unknown): unknown {
    return isBusyError(err) ? err : toBoardError(err, this.primaryKeyOf);
  }

  private count(sql: string): number {
    return Number(pluck<number | bigint>(this.stmt(sql).get()) ?? 0);
  }

  private assertOpen(): void {
    if (this.closing) throw new TypeError("this board content store is closed");
  }

  private assertWritable(): void {
    this.assertOpen();
    this.assertStillWritable();
  }

  // Inside a write transaction, after BEGIN IMMEDIATE, too: now that this connection holds
  // the write lock, a marker written while it waited is seen.
  private assertStillWritable(): void {
    const refusal = this.writeRefusal();
    if (refusal !== null) throw refusal;
  }

  // Leaves the connection out of any transaction. After a doltlite commit point
  // a ROLLBACK undoes nothing, so it is safe either way.
  private rollbackQuietly(): void {
    if (!this.db.inTransaction) return;
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // The connection is already out of the transaction.
    }
  }

  async read<T>(fn: (r: ContentReader) => T): Promise<T> {
    this.assertOpen();
    return withBusyRetry(
      () => {
        const reader = new DoltliteReader(this.stmt);
        try {
          this.db.exec("BEGIN DEFERRED");
          const result = fn(reader);
          if (isThenable(result)) rejectThenable(result, "read");
          this.db.exec("COMMIT");
          return result;
        } catch (err) {
          this.rollbackQuietly();
          throw this.mapError(err);
        } finally {
          reader.finish();
        }
      },
      this.busy,
      this.onBusyRetry,
    );
  }

  async write<T>(fn: (tx: ContentTx) => T, opts: { guard?: WriteGuard } = {}): Promise<T> {
    this.assertWritable();
    const { guard } = opts;
    return this.queue.run(() => withBusyRetry(() => this.attemptWrite(fn, guard), this.busy, this.onBusyRetry));
  }

  // One attempt: one clock read, the guard's enter, BEGIN IMMEDIATE, `fn`, the
  // stalled check, in each-write history a doltlite commit as the last
  // statement, COMMIT, the guard's exit. Anything thrown before the doltlite
  // commit rolls the whole attempt back; once that commit has returned the
  // write is durable and the attempt resolves, whatever COMMIT then says. A
  // guard always locks before the content file, so the lock order across files
  // is guard first, content second.
  private attemptWrite<T>(fn: (tx: ContentTx) => T, guard?: WriteGuard): T {
    if (this.closing && !this.db.isOpen) throw new TypeError("this board content store is closed");
    const now = readClock(this.clock);
    guard?.enter(now);
    try {
      let tx: DoltliteTx | undefined;
      let committed = false;
      try {
        this.db.exec("BEGIN IMMEDIATE");
        this.assertStillWritable();
        const pendingBefore = this.count(STATUS_SQL);
        // Another writer's commit carried what this store had gathered.
        if (this.history.mode === "deferred" && pendingBefore === 0) this.pending.clear();
        const changesBefore = this.count(TOTAL_CHANGES_SQL);
        const journal = new ChangeJournal();
        tx = new DoltliteTx(this.stmt, this.db, now, journal, { actor: this.history.actor, reason: this.history.reason ?? null });
        const result = fn(tx);
        if (isThenable(result)) rejectThenable(result, "write");
        tx.beforeCommit();
        if (this.history.mode === "each-write") {
          // Only a write that changed rows commits: one that only read leaves
          // another writer's pending changes for that writer's own commit.
          if (this.count(TOTAL_CHANGES_SQL) > changesBefore && this.count(STATUS_SQL) > 0) {
            const message = formatCommitMessage({ ...this.history, journal, sweptPending: pendingBefore > 0 });
            this.stmt(COMMIT_SQL).get(message, this.author);
            committed = true;
          }
        }
        try {
          this.db.exec("COMMIT");
        } catch (err) {
          if (!committed) throw err;
          this.rollbackQuietly();
        }
        if (this.history.mode === "deferred") this.pending.merge(journal);
        return result;
      } catch (err) {
        if (!committed) this.rollbackQuietly();
        throw this.mapError(err);
      } finally {
        tx?.finish();
      }
    } finally {
      guard?.exit();
    }
  }

  /**
   * Commits every change in the working set, as one doltlite commit whose
   * message is this store's action and actor and what its writes since the last
   * commit changed. Null when there is nothing to commit. Busy is retried.
   */
  async commitPending(): Promise<BoardCommit | null> {
    this.assertWritable();
    return this.queue.run(() =>
      withBusyRetry(
        () => {
          let committed = false;
          try {
            this.db.exec("BEGIN IMMEDIATE");
            this.assertStillWritable();
            if (this.count(STATUS_SQL) === 0) {
              this.db.exec("ROLLBACK");
              this.pending.clear();
              return null;
            }
            const message = formatCommitMessage({ ...this.history, journal: this.pending, sweptPending: false });
            const hash = String(pluck<string>(this.stmt(COMMIT_SQL).get(message, this.author)));
            committed = true;
            try {
              this.db.exec("COMMIT");
            } catch {
              this.rollbackQuietly();
            }
            this.pending.clear();
            return { hash, message, author: this.author };
          } catch (err) {
            if (!committed) this.rollbackQuietly();
            throw this.mapError(err);
          }
        },
        this.busy,
        this.onBusyRetry,
      ),
    );
  }

  /**
   * Runs `dolt_gc()` once, outside any transaction, after the writes queued
   * before it. Null when another connection holds the board: GC never waits
   * out another writer, and is not retried.
   */
  async collectGarbage(): Promise<GcResult | null> {
    this.assertWritable();
    return this.queue.run(async () => {
      const bytesBefore = fs.statSync(this.file).size;
      const started = performance.now();
      let text: string;
      try {
        text = String(pluck<string>(this.db.prepare("SELECT dolt_gc() AS result").get()));
      } catch (err) {
        if (isBusyError(err)) return null;
        throw this.mapError(err);
      }
      const ms = Math.round(performance.now() - started);
      const parsed = GC_RESULT.exec(text.trim());
      if (parsed === null) throw new Error(`dolt_gc() returned ${JSON.stringify(text)}, not "<n> chunks removed, <m> chunks kept"`);
      return {
        removedChunks: Number(parsed[1]),
        keptChunks: Number(parsed[2]),
        bytesBefore,
        bytesAfter: fs.statSync(this.file).size,
        ms,
      };
    });
  }

  async rebuildNeedsHuman(): Promise<{ before: NeedsHumanEntry[]; after: NeedsHumanEntry[] }> {
    return this.write((tx) => (tx as DoltliteTx).rebuildNeedsHuman());
  }

  describeSchema(): SchemaFileReport {
    this.assertOpen();
    return describeBoardFile(this.db, "content", this.file);
  }

  /** Waits for writes queued before it, then closes the connection. Idempotent. */
  close(): Promise<void> {
    if (!this.closing) {
      this.closing = this.queue
        .run(async () => {
          this.db.close();
        })
        .finally(() => this.queue.release());
    }
    return this.closing;
  }
}
