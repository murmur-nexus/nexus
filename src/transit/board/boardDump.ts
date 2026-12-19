// Every board-content read of a board as plain JSON: info, schema, cards with every per-card
// read, events, needs-human, the board log, history, run profiles and deleted cards. A board
// move compares a copy with its source by this dump (its digest is part of the move protocol,
// src/transit/move/wire.ts, so changing what it reads bumps MOVE_PROTOCOL), and the board-copy
// contract tests compare copies by it. No lease or subscriber read is in it.

import type { BoardService } from "./service.js";
import type {
  BoardEvent,
  BoardLogEntry,
  BoardLogItem,
  CardField,
  Deliverable,
  Report,
  RunProfile,
  SchemaFileReport,
  StageNote,
  StoredCard,
  Transition,
} from "./types.js";
import type { NeedsHumanItem } from "./needsHuman.js";
import type { VisitCounts } from "./visits.js";

/** One card's every per-card read. `card` is the stored card, without the lease-derived `running`. */
export interface CardDump {
  card: StoredCard;
  fields: CardField[];
  dependencies: string[];
  dependents: string[];
  reports: Report[];
  deliverables: Deliverable[];
  stageNotes: StageNote[];
  transitions: Transition[];
  visits: VisitCounts;
  unknownKeys: string | null;
  /** `history({ cardId })`; null when the dump was taken with `cardHistory: false`. */
  history: { commits: BoardLogEntry[]; uncommitted: boolean } | null;
}

/** Every board-content read of a board, as plain JSON. No lease or subscriber read is in it. */
export interface BoardDump {
  info: { boardId: string; createdAt: number };
  /** `describeSchema()[0]`, without its `path`. */
  schema: Omit<SchemaFileReport, "path">;
  /** By number. */
  cards: CardDump[];
  events: BoardEvent[];
  needsHuman: NeedsHumanItem[];
  boardLog: BoardLogItem[];
  history: { commits: BoardLogEntry[]; uncommitted: boolean };
  runProfiles: RunProfile[];
  /** Every card an event names that is not on the board, with its tombstone. By card id. */
  deleted: { cardId: string; tombstone: { number: number; deletedAt: number } | null }[];
  /** `findDeletedCardByNumber(n)` for every number up to the highest live or deleted one that no live card has. */
  deletedByNumber: { number: number; found: { cardId: string; number: number; deletedAt: number } | null }[];
}

/** Round-trips through JSON, so the dump compares as data (no undefined, no class instances). */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Every board-content read of `board`, cards by number. `cardHistory: false` leaves out the
 * per-card history scan (`history({ cardId })`), whose cost grows with the
 * board's commit count; S2 reads its live copies that way.
 */
export async function dumpBoard(board: BoardService, opts: { cardHistory?: boolean } = {}): Promise<BoardDump> {
  const cardHistory = opts.cardHistory ?? true;
  const info = await board.info();
  const [content] = await board.describeSchema();
  const { path: _path, ...schema } = content;
  const listed = (await board.listCards({ includeArchived: true })).sort((a, b) => a.number - b.number);
  const cards: CardDump[] = [];
  for (const { running: _running, ...card } of listed) {
    const id = card.cardId;
    cards.push({
      card,
      fields: await board.getFields(id),
      dependencies: await board.listDependencies(id),
      dependents: await board.listDependents(id),
      reports: await board.listReports(id),
      deliverables: await board.listDeliverables(id, { includeSuperseded: true }),
      stageNotes: await board.listStageNotes(id),
      transitions: await board.listTransitions(id),
      visits: await board.visitCounts(id),
      unknownKeys: await board.getUnknownKeys(id),
      history: cardHistory ? await board.history({ cardId: id }) : null,
    });
  }
  const events = await board.listEvents();
  const live = new Set(listed.map((c) => c.cardId));
  const deletedIds = [...new Set(events.map((e) => e.cardId).filter((id): id is string => id !== null && !live.has(id)))].sort();
  const deleted: BoardDump["deleted"] = [];
  for (const cardId of deletedIds) deleted.push({ cardId, tombstone: await board.deletedCard(cardId) });
  const liveNumbers = new Set(listed.map((c) => c.number));
  const top = Math.max(0, ...listed.map((c) => c.number), ...deleted.map((d) => d.tombstone?.number ?? 0));
  const deletedByNumber: BoardDump["deletedByNumber"] = [];
  for (let n = 1; n <= top; n++) {
    if (!liveNumbers.has(n)) deletedByNumber.push({ number: n, found: await board.findDeletedCardByNumber(n) });
  }
  return plain({
    info: { boardId: info.boardId, createdAt: info.createdAt },
    schema,
    cards,
    events,
    needsHuman: await board.needsHuman(),
    boardLog: await board.boardLog(),
    history: await board.history(),
    runProfiles: await board.listAllRunProfiles(),
    deleted,
    deletedByNumber,
  });
}
