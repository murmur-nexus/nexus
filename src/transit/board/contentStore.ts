import type {
  BoardEvent,
  BoardLogEntry,
  CardField,
  CardSnapshot,
  CommitLookup,
  CardStatus,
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
  RunProfile,
  SchemaFileReport,
  StageNote,
  StoredCard,
  Transition,
} from "./types.js";
import type { BoardCommit } from "./history.js";
import type { NeedsHumanEntry } from "./needsHuman.js";

// The one interface board content sits behind (ADR 0017 e). It is implemented
// on doltlite (DoltliteContentStore, ./doltliteContentStore.ts), which gives the
// board a history: a commit per tick and per command write.

export interface ContentReader {
  boardInfo(): { boardId: string; createdAt: number };
  getCard(cardId: string): StoredCard | null;
  findCardByNumber(n: number): StoredCard | null;
  findCardByLegacyId(legacyId: string): StoredCard | null;
  /** Ordered by stage, position, number. Archived cards only with `includeArchived`. */
  listCards(filter?: { stage?: string; status?: CardStatus; includeArchived?: boolean }): StoredCard[];
  /** Ordered by name. */
  getFields(cardId: string): CardField[];
  /** Card ids `cardId` depends on, sorted. */
  listDependencies(cardId: string): string[];
  /** Card ids that depend on `cardId`, sorted. */
  listDependents(cardId: string): string[];
  /** Oldest first. */
  listReports(cardId: string, filter?: { stage?: string }): Report[];
  /** Oldest first. Superseded deliverables only with `includeSuperseded`. */
  listDeliverables(
    cardId: string,
    filter?: { kind?: string; producedBy?: string; includeSuperseded?: boolean },
  ): Deliverable[];
  /** Ordered by stage, then origin stage. */
  listStageNotes(cardId: string, filter?: { stage?: string }): StageNote[];
  /** Oldest first. */
  listTransitions(cardId: string): Transition[];
  /** The canonical TOML text of the card's unknown card-file keys, or null when it has none. */
  getUnknownKeys(cardId: string): string | null;
  /** `event_id` ascending, strictly after `after` when given. */
  listEvents(filter?: { after?: string; cardId?: string; needsHuman?: boolean; limit?: number; kinds?: readonly string[] }): BoardEvent[];
  /**
   * The events as commit `hash` (a full hash) held them, `event_id` ascending;
   * with `cardId`, only that card's. Throws a pre-history board's `legacy-content` error.
   */
  listEventsAt(hash: string, filter?: { cardId?: string }): BoardEvent[];
  /**
   * Every card's number, deleted cards included, as commit `at` (a full hash)
   * held them, or as they are now when `at` is null; by number.
   */
  cardNumbers(at: string | null): { cardId: string; number: number }[];
  /** The open needs_human items, the projection of the event log; oldest `sinceEventId` first. */
  listNeedsHuman(filter?: { cardId?: string }): NeedsHumanEntry[];
  /**
   * The tombstone of a deleted card, or null. A deleted card is in no other
   * read: `getCard`, `findCardByNumber`, `findCardByLegacyId` and `listCards`
   * never return it. Its events, reports and transitions stay readable by id.
   */
  deletedCard(cardId: string): { number: number; deletedAt: number } | null;
  /** A deleted card's tombstone by number, or null. */
  findDeletedCardByNumber(n: number): { cardId: string; number: number; deletedAt: number } | null;
  /** The run profiles of one stage address and capsule, newest first (`ended_at`, then `profile_id`, descending). */
  listRunProfiles(filter: { address: string; capsuleKey: string; limit?: number }): RunProfile[];
  /** Every run profile, newest first; with `address`, only that address's. */
  listAllRunProfiles(filter?: { address?: string }): RunProfile[];

  // Board history: the doltlite commits.

  /**
   * Newest first, in dolt_log order. With `cardId`, only commits that changed a
   * row of the card (CARD_TABLES). `limit` keeps the first n. Uncommitted
   * changes are never listed.
   */
  listCommits(filter?: { cardId?: string; limit?: number }): BoardLogEntry[];
  /** A full hash or a unique prefix of at least MIN_COMMIT_PREFIX hex digits, any case. */
  resolveCommit(ref: string): CommitLookup;
  /** The first parent; null for the root commit. Throws BoardNotFoundError("commit", hash) for an unknown hash. */
  parentCommit(hash: string): string | null;
  /**
   * The card at commit `at` (a full hash), or as it is now when `at` is null
   * (uncommitted changes included). Null when the card had no row then. A
   * deleted card's snapshot has `deletedAt` set.
   */
  cardSnapshot(cardId: string, at: string | null): CardSnapshot | null;
  /** Whether any change is not yet in a commit: on the board, or with `cardId` on a row of that card. */
  hasUncommitted(filter?: { cardId?: string }): boolean;
}

/**
 * One write transaction. Every row it writes carries `now()`. Every method that
 * names a card throws BoardNotFoundError when the card does not exist, and every
 * method that changes a card, its fields or its dependencies sets the card's
 * `updatedAt` to `now()`.
 */
export interface ContentTx extends ContentReader {
  /** The clock value bound to this transaction, read once per attempt. */
  now(): number;
  /** `number` is the board's next number; `position` defaults to the stage's largest + 1024; `status` to `idle` (`stalled` needs a raise in the same write). */
  createCard(input: NewCard): StoredCard;
  updateCard(cardId: string, patch: { title?: string; epic?: string | null; legacyId?: string | null }): StoredCard;
  /**
   * Replaces the card's touch declaration with `touches` (sorted and
   * de-duplicated here; empty clears it). True when it changed; an unchanged
   * declaration writes nothing.
   */
  setCardTouches(cardId: string, touches: readonly string[]): boolean;
  /**
   * `position` defaults to the target stage's largest + 1024. A move to another
   * stage closes the card's open needs_human item with `needs-human-cleared`,
   * unless this write raised it.
   */
  moveCard(cardId: string, to: { stage: string; position?: number }): StoredCard;
  /**
   * A change of status closes the card's open needs_human item with
   * `needs-human-cleared`, unless this write raised it. A card set `stalled` must
   * have an item raised by COMMIT, or the write fails with
   * `BoardConstraintError` `needs-human`.
   */
  setCardStatus(cardId: string, status: CardStatus): StoredCard;
  /** Sets `archivedAt` to now, closing any open needs_human item; archiving an archived card changes nothing. */
  archiveCard(cardId: string): StoredCard;
  /** Inserts or replaces the field. */
  setField(cardId: string, field: { name: string; type: FieldType; value: string | null }): void;
  deleteField(cardId: string, name: string): boolean;
  /** Idempotent. */
  addDependency(cardId: string, dependsOn: string): void;
  removeDependency(cardId: string, dependsOn: string): boolean;
  /**
   * Stores the card's unknown card-file keys, or removes them on null. Sets
   * `updatedAt` only when the stored text actually changes.
   */
  setUnknownKeys(cardId: string, toml: string | null): void;
  /**
   * Deletes the card, leaving a tombstone: closes its open needs_human item
   * (`needs-human-cleared`, cause `deleted`), removes its fields, its
   * dependency edges both ways, its deliverables, its stage notes and its
   * unknown keys, frees its legacy id, and appends `card-deleted`. Its
   * number is never reused, and its events, reports and transitions stay.
   */
  deleteCard(cardId: string, opts: { actor: string }): void;
  recordReport(input: NewReport): Report;
  addDeliverable(input: NewDeliverable): Deliverable;
  /** Removes the card's deliverables produced by any of `producedBy`; returns how many. */
  clearDeliverables(cardId: string, producedBy: readonly string[]): number;
  /**
   * Removes the card's deliverables whose ids are in `deliverableIds`,
   * superseded rows included; returns how many. Another card's rows are never
   * touched, and an empty list removes nothing.
   */
  removeDeliverables(cardId: string, deliverableIds: readonly string[]): number;
  /**
   * Marks the card's current deliverables produced by any of `producedBy` as
   * superseded by `transitionId`, at `now()`; returns how many. A row already
   * superseded keeps its first mark.
   */
  supersedeDeliverables(cardId: string, producedBy: readonly string[], transitionId: string): number;
  /** Inserts or replaces the note for (card, stage, originStage). */
  putStageNote(input: NewStageNote): StageNote;
  /** Removes the card's stage notes matching every given filter key; returns how many. */
  clearStageNotes(cardId: string, filter?: { stage?: string; originStage?: string }): number;
  recordTransition(input: NewTransition): Transition;
  /**
   * Records what one capsule run used. It names its card but needs no card row,
   * changes no card, and is never removed: a card's deletion keeps its profiles.
   */
  recordRunProfile(input: NewRunProfile): RunProfile;
  /**
   * Refuses a kind outside src/transit/board/events.ts, and a needs_human raise
   * with no card or no reason, with TypeError and nothing written. A raise opens
   * or refreshes the card's open item; `needs-human-resolved` and
   * `needs-human-cleared` close it.
   */
  appendEvent(input: NewEvent): BoardEvent;
}

/**
 * A precondition held for the length of one write attempt. `enter` runs before
 * the content transaction begins, with the attempt's clock value, and either
 * takes what it needs or throws having taken nothing; `exit` runs after the
 * content COMMIT or ROLLBACK, whenever `enter` returned. Both are synchronous,
 * so nothing else in the process runs between them.
 */
export interface WriteGuard {
  enter(now: number): void;
  exit(): void;
}

/** What one `dolt_gc()` reclaimed. */
export interface GcResult {
  removedChunks: number;
  keptChunks: number;
  /** The content file's size before and after, in bytes. */
  bytesBefore: number;
  bytesAfter: number;
  ms: number;
}

export interface ContentStore {
  /** Busy-retried; `fn` sees one consistent snapshot. */
  read<T>(fn: (r: ContentReader) => T): Promise<T>;
  /** The single writer (D3): see BoardService.write. With a guard, every attempt runs inside it. */
  write<T>(fn: (tx: ContentTx) => T, opts?: { guard?: WriteGuard }): Promise<T>;
  /**
   * Commits everything written and not yet committed, with a message naming the
   * store's action, actor and what its writes changed; null when nothing was
   * pending. Busy-retried, as writes are.
   */
  commitPending(): Promise<BoardCommit | null>;
  /** Collects the content file's garbage once; null when another connection holds the board. Not retried. */
  collectGarbage(): Promise<GcResult | null>;
  /** In one write: the open needs_human items, then the same replaced by the fold of every event. */
  rebuildNeedsHuman(): Promise<{ before: NeedsHumanEntry[]; after: NeedsHumanEntry[] }>;
  describeSchema(): SchemaFileReport;
  close(): Promise<void>;
}
