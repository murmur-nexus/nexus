import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { awaitingSince, awaitingTimedOut, confirmationOf } from "./awaiting.js";
import { movedOutError, readMovedOut, type MovedOutMarker } from "./movedOut.js";
import { resolveBusyPolicy, withBusyRetry, type BusyPolicy } from "./busy.js";
import { MachineCapsuleBudget } from "./capacity.js";
import type { ContentStore, ContentTx, GcResult } from "./contentStore.js";
import type { DoltliteDatabase } from "./doltlite.js";
import { DoltliteContentStore, initializeContentFile, readClock } from "./doltliteContentStore.js";
import { openDoltliteFile } from "./doltliteFile.js";
import { BoardFileError, BoardNotFoundError } from "./errors.js";
import { ensureBoardGitignore } from "./gitignore.js";
import type { BoardCommit, BoardHistory } from "./history.js";
import { assertClaimRequest, assertDaemonId, assertRunId, assertRunToken, assertTtl, type RunId } from "./leaseInput.js";
import { expiryEffect, expiryStallReason } from "./expiry.js";
import { LeaseStore } from "./leaseStore.js";
import { CONTENT_MIGRATIONS, LEASE_MIGRATIONS } from "./migrations.js";
import { boardPaths } from "./paths.js";
import { openSqliteFile } from "./sqliteFile.js";
import type { NewDelivery, QueuedDelivery, StreakNote, Subscriber, SubscriberState } from "./subscriptionStore.js";
import { type NeedsHumanEntry, type NeedsHumanItem } from "./needsHuman.js";
import { positionFor } from "./placement.js";
import { countVisits, visitCapReason, type VisitCounts } from "./visits.js";
import { parseResourcesUsed, type MemberResources } from "../resources/limitsReached.js";
import { isRecord } from "../../util.js";
import type {
  AwaitingRule,
  BoardEvent,
  PresetContentRecord,
  ReadinessFinding,
  StageReadinessInput,
  StageReadinessRecord,
  BoardInfo,
  BoardLogEntry,
  BoardLogItem,
  BoardPaths,
  Card,
  CardField,
  CardSnapshot,
  CardStatus,
  ClaimRequest,
  ClaimResult,
  CommitLookup,
  Deliverable,
  ExpiredLease,
  ExpiryEffect,
  Lease,
  NewEvent,
  NewRunProfile,
  Report,
  ResolveResult,
  RunProfile,
  RunToken,
  SchemaReport,
  SettledAwaiting,
  StageNote,
  StoredCard,
  Transition,
} from "./types.js";

// The board service: the only way to read or write a Transit board. It owns two files, the lease file and the content store, and
// derives "running" from both when it reads the second: a live lease on an
// idle card (D2, `isCardRunning`). Every input
// and output is a plain JSON value so a transport can wrap it unchanged.

export interface OpenBoardOptions {
  projectDir: string;
  /** Epoch milliseconds, read once per write attempt and once per read that needs now (D6). Default `Date.now`. */
  clock?: () => number;
  busy?: Partial<BusyPolicy>;
  /** Called before each busy retry, with the attempt that failed. */
  onBusyRetry?: (attempt: number, err: unknown) => void;
  /**
   * Open only a board that exists: a missing content file is refused with
   * `BoardFileError` `missing` before any directory or file is created.
   */
  mustExist?: boolean;
  /**
   * How content writes are committed to the board's history. Default: each
   * write in its own commit, as `write (nexus transit)`. A driver opens
   * `deferred` and commits once per tick with `commitPending`.
   */
  history?: BoardHistory;
}

const CONSTRUCT = Symbol("BoardService");

interface BoardServiceParts {
  paths: BoardPaths;
  content: ContentStore;
  leases: LeaseStore;
  clock: () => number;
  busy: BusyPolicy;
  onBusyRetry?: (attempt: number, err: unknown) => void;
}

/**
 * Opens a project's board, creating either file that is missing. The lease file
 * opens first; if the content file then fails, the lease file is closed again.
 */
export async function openBoard(opts: OpenBoardOptions): Promise<BoardService> {
  return openBoardInternal(opts);
}

/**
 * @internal `openBoard` with test seams: `claimSql` replaces the claim
 * statement, which is how the race test's control runs the claim unguarded.
 */
export async function openBoardInternal(opts: OpenBoardOptions, internals?: { claimSql?: string }): Promise<BoardService> {
  if (typeof opts?.projectDir !== "string" || opts.projectDir === "") {
    throw new TypeError("openBoard needs a projectDir");
  }
  const paths = boardPaths(opts.projectDir);
  let isDir = false;
  try {
    isDir = fs.statSync(paths.projectDir).isDirectory();
  } catch {
    // Missing: refused below.
  }
  if (!isDir) throw new BoardFileError(paths.projectDir, "missing");
  if (opts.mustExist && !fs.existsSync(paths.contentFile)) throw new BoardFileError(paths.contentFile, "missing");

  const clock = opts.clock ?? Date.now;
  const busy = resolveBusyPolicy(opts.busy);
  fs.mkdirSync(paths.dir, { recursive: true });

  const leaseDb = await withBusyRetry(
    () => openSqliteFile(paths.leaseFile, "leases", LEASE_MIGRATIONS, { busyTimeoutMs: busy.busyTimeoutMs }),
    busy,
    opts.onBusyRetry,
  );
  let contentDb: DoltliteDatabase;
  try {
    contentDb = await withBusyRetry(
      () =>
        openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS, {
          busyTimeoutMs: busy.busyTimeoutMs,
          initialize: (db) => initializeContentFile(db, readClock(clock)),
        }),
      busy,
      opts.onBusyRetry,
    );
  } catch (err) {
    leaseDb.close();
    throw err;
  }
  // Both files opened, so this is a board: make sure its runtime state stays
  // out of git. Never throws, and never touches a file already there.
  ensureBoardGitignore(paths.gitignoreFile);

  return new BoardService(CONSTRUCT, {
    paths,
    content: new DoltliteContentStore({
      db: contentDb,
      file: paths.contentFile,
      clock,
      busy,
      onBusyRetry: opts.onBusyRetry,
      ...(opts.history === undefined ? {} : { history: opts.history }),
      writeRefusal: () => {
        const marker = readMovedOut(paths);
        return marker === null ? null : movedOutError(marker);
      },
    }),
    leases: new LeaseStore(leaseDb, paths.leaseFile, internals),
    clock,
    busy,
    onBusyRetry: opts.onBusyRetry,
  });
}

/**
 * D2 as refined by 0f3a7491 D-1: a card is running while it holds a live lease
 * and its stored status is `idle`. Claims are made only on idle cards and every
 * holder ends by writing a non-idle status, a move or idle in place, so a live
 * lease on a non-idle card is a leftover, not a run.
 */
function isCardRunning(card: StoredCard, liveCardIds: Set<string>): boolean {
  return liveCardIds.has(card.cardId) && card.status === "idle";
}

/** One open board. Instances come from `openBoard`. */
export class BoardService {
  readonly paths: BoardPaths;
  private readonly content: ContentStore;
  private readonly leases: LeaseStore;
  private readonly clock: () => number;
  private readonly busy: BusyPolicy;
  private readonly onBusyRetry?: (attempt: number, err: unknown) => void;
  private closing: Promise<void> | null = null;

  /** @internal Use `openBoard`. */
  constructor(token: typeof CONSTRUCT, parts: BoardServiceParts) {
    if (token !== CONSTRUCT) throw new TypeError("use openBoard() to open a board");
    this.paths = Object.freeze({ ...parts.paths });
    this.content = parts.content;
    this.leases = parts.leases;
    this.clock = parts.clock;
    this.busy = parts.busy;
    this.onBusyRetry = parts.onBusyRetry;
  }

  private assertOpen(): void {
    if (this.closing) throw new TypeError("this board service is closed");
  }

  // Every lease operation but the claim: busy is retried, then BoardBusyError,
  // never a wrong answer.
  private withLeases<T>(fn: (leases: LeaseStore) => T): Promise<T> {
    return withBusyRetry(() => fn(this.leases), this.busy, this.onBusyRetry);
  }

  // One clock read, one liveLeases(now): the ids of every card holding a live
  // lease now. Running also needs the card idle (D2, `isCardRunning`).
  private async runningCardIds(): Promise<Set<string>> {
    const now = readClock(this.clock);
    const live = await this.withLeases((l) => l.liveLeases(now));
    return new Set(live.map((lease) => lease.cardId));
  }

  private withRunning(cards: StoredCard[], running: Set<string>): Card[] {
    return cards.map((card) => ({ ...card, running: isCardRunning(card, running) }));
  }

  /**
   * The moved-out marker `board backup --move` left on this copy (read now), or null when
   * this copy is the board's home. While there is one, every content write and every claim,
   * subscribe and unsubscribe rejects with BoardMovedOutError.
   */
  movedOut(): MovedOutMarker | null {
    return readMovedOut(this.paths);
  }

  // The lease-file writes a moved-out copy must refuse; content writes check the marker in the content store.
  private assertHome(): void {
    const marker = readMovedOut(this.paths);
    if (marker !== null) throw movedOutError(marker);
  }

  async info(): Promise<BoardInfo> {
    this.assertOpen();
    const board = await this.content.read((r) => r.boardInfo());
    return { ...board, paths: { ...this.paths } };
  }

  /**
   * Runs `fn` as one content transaction through the board's single writer (D3)
   * and resolves with its result only after COMMIT has returned.
   *
   * `fn` must be synchronous, and must have no effects outside `tx`: a busy
   * database at any point before the write's commit rolls the attempt back and
   * runs `fn` again from the start. In `each-write` history a write that changed
   * content ends in its own commit of the board's history, and once that commit
   * has returned the write is never run again. A callback that returns a promise is rolled back and
   * rejected with TypeError. When busy retries run out the write rejects with
   * BoardBusyError, `applied: false`: nothing it did was committed.
   */
  async write<T>(fn: (tx: ContentTx) => T): Promise<T> {
    this.assertOpen();
    return this.content.write(fn);
  }

  async getCard(cardId: string): Promise<Card> {
    const card = await this.findCard({ cardId });
    if (!card) throw new BoardNotFoundError("card", cardId);
    return card;
  }

  async findCard(ref: { cardId: string } | { number: number } | { legacyId: string }): Promise<Card | null> {
    this.assertOpen();
    const card = await this.content.read((r) =>
      "cardId" in ref ? r.getCard(ref.cardId) : "number" in ref ? r.findCardByNumber(ref.number) : r.findCardByLegacyId(ref.legacyId),
    );
    if (!card) return null;
    return this.withRunning([card], await this.runningCardIds())[0];
  }

  async listCards(
    filter: { stage?: string; status?: CardStatus; includeArchived?: boolean; running?: boolean } = {},
  ): Promise<Card[]> {
    this.assertOpen();
    const { running, ...contentFilter } = filter;
    const cards = this.withRunning(await this.content.read((r) => r.listCards(contentFilter)), await this.runningCardIds());
    return running === undefined ? cards : cards.filter((card) => card.running === running);
  }

  async getFields(cardId: string): Promise<CardField[]> {
    this.assertOpen();
    return this.content.read((r) => r.getFields(cardId));
  }

  async listDependencies(cardId: string): Promise<string[]> {
    this.assertOpen();
    return this.content.read((r) => r.listDependencies(cardId));
  }

  async listDependents(cardId: string): Promise<string[]> {
    this.assertOpen();
    return this.content.read((r) => r.listDependents(cardId));
  }

  async listReports(cardId: string, filter?: { stage?: string }): Promise<Report[]> {
    this.assertOpen();
    return this.content.read((r) => r.listReports(cardId, filter));
  }

  async listDeliverables(
    cardId: string,
    filter?: { kind?: string; producedBy?: string; includeSuperseded?: boolean },
  ): Promise<Deliverable[]> {
    this.assertOpen();
    return this.content.read((r) => r.listDeliverables(cardId, filter));
  }

  async listStageNotes(cardId: string, filter?: { stage?: string }): Promise<StageNote[]> {
    this.assertOpen();
    return this.content.read((r) => r.listStageNotes(cardId, filter));
  }

  async listTransitions(cardId: string): Promise<Transition[]> {
    this.assertOpen();
    return this.content.read((r) => r.listTransitions(cardId));
  }

  /** The card's visits per stage, from one read of the card and its transitions. */
  async visitCounts(cardId: string): Promise<VisitCounts> {
    this.assertOpen();
    const counts = await this.content.read((r) => {
      const card = r.getCard(cardId);
      return card === null ? null : countVisits(card, r.listTransitions(cardId));
    });
    if (counts === null) throw new BoardNotFoundError("card", cardId);
    return counts;
  }

  async listEvents(filter?: { after?: string; cardId?: string; needsHuman?: boolean; limit?: number; kinds?: readonly string[] }): Promise<BoardEvent[]> {
    this.assertOpen();
    return this.content.read((r) => r.listEvents(filter));
  }

  /**
   * The open needs_human items, oldest first, each with its card. The items are
   * the projection of the event log; only the board service raises or clears one.
   */
  async needsHuman(filter: { cardId?: string } = {}): Promise<NeedsHumanItem[]> {
    this.assertOpen();
    const found = await this.content.read((r) =>
      r.listNeedsHuman(filter).map((entry) => ({ entry, card: r.getCard(entry.cardId)! })),
    );
    if (found.length === 0) return [];
    const running = await this.runningCardIds();
    return found.map(({ entry, card }) => ({ ...entry, card: { ...card, running: isCardRunning(card, running) } }));
  }

  /**
   * A person clears the card's open needs_human item, in one write. The card
   * stays where it is. With `eventId`, only the item whose latest raise is that
   * event is cleared; a later raise makes it `superseded`.
   */
  async resolveNeedsHuman(cardId: string, opts: { actor: string; note?: string; eventId?: string }): Promise<ResolveResult> {
    this.assertOpen();
    if (typeof opts?.actor !== "string" || opts.actor.trim() === "") throw new TypeError("resolveNeedsHuman needs an actor");
    return this.content.write((tx): ResolveResult => {
      if (tx.getCard(cardId) === null) throw new BoardNotFoundError("card", cardId);
      const [entry] = tx.listNeedsHuman({ cardId });
      if (entry === undefined) return { resolved: false, reason: "not-raised" };
      if (opts.eventId !== undefined && opts.eventId !== entry.eventId) return { resolved: false, reason: "superseded", entry };
      const event = tx.appendEvent({
        cardId,
        kind: "needs-human-resolved",
        payload: { resolves: entry.eventId, actor: opts.actor, note: opts.note ?? null },
        needsHuman: false,
      });
      return { resolved: true, event, entry };
    });
  }

  /**
   * Stores an opaque `domain` event, payload untouched, and returns
   * the card it names as read in the same write (null for a cardless event).
   * It raises needs_human when it names a card and `needsHumanNames` (the
   * preset's `domain_events.needs_human`) lists its name; a non-empty `note`
   * becomes the reason's second line, `note: <note>`. A `cardId` that names no
   * card rejects with BoardNotFoundError and writes nothing.
   */
  async appendDomainEvent(
    input: { name: string; cardId?: string | null; payload?: unknown; note?: string | null },
    opts: { needsHumanNames: readonly string[] },
  ): Promise<{ event: BoardEvent; raised: boolean; card: StoredCard | null }> {
    this.assertOpen();
    const cardId = input.cardId ?? null;
    const raised = cardId !== null && opts.needsHumanNames.includes(input.name);
    const note = typeof input.note === "string" && input.note !== "" ? `\nnote: ${input.note}` : "";
    const event: NewEvent = {
      cardId,
      kind: "domain",
      name: input.name,
      payload: input.payload,
      needsHuman: raised,
      ...(raised
        ? { reason: `domain event "${input.name}" arrived, and the preset lists it under domain_events.needs_human${note}` }
        : {}),
    };
    return this.content.write((tx) => {
      const card = cardId === null ? null : tx.getCard(cardId);
      if (cardId !== null && card === null) throw new BoardNotFoundError("card", cardId);
      return { event: tx.appendEvent(event), raised, card };
    });
  }

  /**
   * Records something done outside a board command (`nexus transit log add`):
   * one `log-entry` event, payload `{ what, stage? }`, in one write; `stage` is
   * the named card's stage. Returns the event and the card as read in the same
   * write (null for a cardless entry). Moves nothing and changes no card. A
   * blank `what` rejects with TypeError, and a `cardId` naming no card (or a
   * deleted one) with BoardNotFoundError, both before anything is written. An
   * archived card is accepted.
   */
  async appendLogEntry(input: { what: string; cardId?: string | null }): Promise<{ event: BoardEvent; card: StoredCard | null }> {
    this.assertOpen();
    if (typeof input?.what !== "string" || input.what.trim() === "") throw new TypeError("a log entry needs non-blank text saying what was done");
    const cardId = input.cardId ?? null;
    return this.content.write((tx) => {
      const card = cardId === null ? null : tx.getCard(cardId);
      if (cardId !== null && card === null) throw new BoardNotFoundError("card", cardId);
      const event = tx.appendEvent({
        cardId,
        kind: "log-entry",
        payload: card === null ? { what: input.what } : { what: input.what, stage: card.stage },
      });
      return { event, card };
    });
  }

  /**
   * Records each address's readiness on its host: one cardless `stage-readiness` event
   * per record, all in one write, each naming `actor` (the driver's daemon id). Never
   * raises needs_human. A malformed record rejects with TypeError before anything is written.
   */
  async recordStageReadiness(records: readonly StageReadinessInput[], actor: string): Promise<BoardEvent[]> {
    this.assertOpen();
    if (typeof actor !== "string" || actor === "") throw new TypeError("a readiness record needs the driver's daemon id as its actor");
    if (!Array.isArray(records)) throw new TypeError("recordStageReadiness takes a list of records");
    const payloads = records.map((r, i) => readinessPayload(r, i, actor));
    if (payloads.length === 0) return [];
    return this.content.write((tx) =>
      payloads.map((payload) => tx.appendEvent({ cardId: null, kind: "stage-readiness", payload, needsHuman: false })),
    );
  }

  /** The newest `stage-readiness` record per (host, address), oldest first; with `host`, only that host's. */
  async stageReadiness(filter: { host?: string } = {}): Promise<StageReadinessRecord[]> {
    this.assertOpen();
    const events = await this.content.read((r) => r.listEvents({ kinds: ["stage-readiness"] }));
    const newest = new Map<string, StageReadinessRecord>();
    for (const event of events) {
      const record = readinessRecordOf(event);
      if (record === null || (filter.host !== undefined && record.host !== filter.host)) continue;
      const key = `${record.host}\n${record.address}`;
      newest.delete(key);
      newest.set(key, record);
    }
    return [...newest.values()].sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0));
  }

  /**
   * Records the content digest of the preset a driver took up on `host`: one cardless
   * `preset-content-recorded` event naming `actor`. A malformed input rejects with TypeError.
   */
  async recordPresetContent(
    input: { host: string; digest: string; files: readonly { path: string; sha256: string | null }[] },
    actor: string,
  ): Promise<BoardEvent> {
    this.assertOpen();
    if (typeof input?.host !== "string" || input.host === "") throw new TypeError("a preset content record needs a host name");
    if (typeof input.digest !== "string" || !input.digest.startsWith("sha256:")) throw new TypeError("a preset content digest is sha256:<hex>");
    if (!Array.isArray(input.files) || input.files.some((f) => typeof f?.path !== "string" || (f.sha256 !== null && typeof f.sha256 !== "string"))) {
      throw new TypeError("a preset content record's files are { path, sha256 } entries");
    }
    if (typeof actor !== "string" || actor === "") throw new TypeError("a preset content record needs the driver's daemon id as its actor");
    const payload = { host: input.host, digest: input.digest, files: input.files.map((f) => ({ path: f.path, sha256: f.sha256 })), actor };
    return this.content.write((tx) => tx.appendEvent({ cardId: null, kind: "preset-content-recorded", payload, needsHuman: false }));
  }

  /** The newest `preset-content-recorded` record for `host`, or null when there is none. */
  async latestPresetContent(host: string): Promise<PresetContentRecord | null> {
    this.assertOpen();
    const events = await this.content.read((r) => r.listEvents({ kinds: ["preset-content-recorded"] }));
    for (let i = events.length - 1; i >= 0; i--) {
      const record = presetContentOf(events[i]);
      if (record !== null && record.host === host) return record;
    }
    return null;
  }

  /**
   * The board's log: every stored event, from every card and from the board
   * itself, oldest first, each with its card's number (deleted cards included;
   * null for a cardless event). With `cardId`, only that card's; with `after`,
   * only events after that id; `limit` (a positive integer) keeps the newest n.
   * With `at` (a full hash), the events and card numbers as that commit held
   * them; `at` with `after` is misuse (TypeError).
   */
  async boardLog(filter: { cardId?: string; after?: string; at?: string; limit?: number } = {}): Promise<BoardLogItem[]> {
    this.assertOpen();
    const { cardId, after, at, limit } = filter;
    if (at !== undefined && after !== undefined) throw new TypeError("boardLog reads at a commit or after an event, not both");
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
      throw new TypeError(`boardLog limit must be a positive integer, got ${limit}`);
    }
    return this.content.read((r) => {
      const events =
        at === undefined
          ? r.listEvents({ ...(cardId === undefined ? {} : { cardId }), ...(after === undefined ? {} : { after }) })
          : r.listEventsAt(at, cardId === undefined ? {} : { cardId });
      const numbers = new Map(r.cardNumbers(at ?? null).map((c) => [c.cardId, c.number]));
      const kept = limit === undefined ? events : events.slice(-limit);
      return kept.map((event) => ({ event, number: event.cardId === null ? null : (numbers.get(event.cardId) ?? null) }));
    });
  }

  /**
   * Replays the whole event log into the open needs_human items, in one write.
   * `changed` says whether the stored items differed from the replay.
   */
  async rebuildNeedsHuman(): Promise<{ before: NeedsHumanEntry[]; after: NeedsHumanEntry[]; changed: boolean }> {
    this.assertOpen();
    const { before, after } = await this.content.rebuildNeedsHuman();
    return { before, after, changed: !isDeepStrictEqual(before, after) };
  }

  /** The canonical TOML text of the card's unknown card-file keys, or null. */
  async getUnknownKeys(cardId: string): Promise<string | null> {
    this.assertOpen();
    return this.content.read((r) => r.getUnknownKeys(cardId));
  }

  async getLease(cardId: string, track: string): Promise<Lease | null> {
    this.assertOpen();
    return this.withLeases((l) => l.getLease(cardId, track));
  }

  async listLeases(filter?: { cardId?: string }): Promise<Lease[]> {
    this.assertOpen();
    return this.withLeases((l) => l.listLeases(filter));
  }

  /** Leases held and unexpired at one clock read. */
  async liveLeases(): Promise<Lease[]> {
    this.assertOpen();
    const now = readClock(this.clock);
    return this.withLeases((l) => l.liveLeases(now));
  }

  /** `Card.running` for one card: a live lease on any track and status `idle`. False for a card not on the board. */
  async isRunning(cardId: string): Promise<boolean> {
    this.assertOpen();
    const card = await this.content.read((r) => r.getCard(cardId));
    if (!card) return false;
    return isCardRunning(card, await this.runningCardIds());
  }

  /**
   * Hands the key `(cardId, track)` to `daemonId` if no one holds it live and
   * the reservation of `capsules` fits both ceilings: the project's, counted in
   * the claim statement across every daemon on this board, and `machine`'s,
   * counted across every Transit driver on this machine and made under the
   * machine file's lock, before the project's. One attempt; a
   * lost race, a full ceiling or a busy file resolves `claimed: false` and never
   * rejects. Rejects only for invalid input (TypeError), a card not on the board
   * (BoardNotFoundError) or a SQLite failure other than busy.
   */
  async claim(req: ClaimRequest): Promise<ClaimResult> {
    this.assertOpen();
    this.assertHome();
    assertClaimRequest(req);
    if (req.machine !== undefined && !(req.machine instanceof MachineCapsuleBudget)) {
      throw new TypeError("machine must be a MachineCapsuleBudget");
    }
    const card = await this.content.read((r) => r.getCard(req.cardId));
    if (!card) throw new BoardNotFoundError("card", req.cardId);
    const attempt = () => this.leases.claim(req, readClock(this.clock));
    return req.machine ? req.machine.admit(this, req, attempt) : attempt();
  }

  /** Extends `run`'s lease to now + `ttlMs`; `held: false` once `run` has lost the key. */
  async heartbeat(run: RunToken, ttlMs: number): Promise<{ held: true; expiresAt: number } | { held: false }> {
    this.assertOpen();
    assertRunToken(run);
    assertTtl(ttlMs);
    return this.withLeases((l) => l.heartbeat(run, ttlMs, readClock(this.clock)));
  }

  /**
   * Takes the key `(cardId, track)` for `daemonId` whoever holds it, live or
   * not, advancing its fence so the previous holder's token is stale at once.
   * A person's intervention takes the keys of the card it acts on this way
   * (fcbde9e4 D-4). `previous` is the row as it was, or null when the key was
   * never claimed. Busy is retried as other lease operations are.
   */
  async seize(req: { cardId: string; track: string; daemonId: string; ttlMs: number }): Promise<{
    run: RunToken;
    previous: Lease | null;
    expiresAt: number;
  }> {
    this.assertOpen();
    if (typeof req !== "object" || req === null) throw new TypeError("seize needs a request object");
    if (typeof req.cardId !== "string" || req.cardId === "") throw new TypeError(`cardId must be a non-empty string, got ${String(req.cardId)}`);
    if (typeof req.track !== "string" || req.track === "") throw new TypeError(`track must be a non-empty string, got ${String(req.track)}`);
    assertDaemonId(req.daemonId);
    assertTtl(req.ttlMs);
    const card = await this.content.read((r) => r.getCard(req.cardId));
    if (!card) throw new BoardNotFoundError("card", req.cardId);
    return this.withLeases((l) => l.seize(req, readClock(this.clock)));
  }

  /** The tombstone of a deleted card, or null when `cardId` names no deleted card. */
  async deletedCard(cardId: string): Promise<{ number: number; deletedAt: number } | null> {
    this.assertOpen();
    return this.content.read((r) => r.deletedCard(cardId));
  }

  /** A deleted card's tombstone by number, or null when no deleted card had number `n`. */
  async findDeletedCardByNumber(n: number): Promise<{ cardId: string; number: number; deletedAt: number } | null> {
    this.assertOpen();
    return this.content.read((r) => r.findDeletedCardByNumber(n));
  }

  // ── Board history (read only: none of these writes or commits) ───────────

  /** The board's commits, or with `cardId` the card's, newest first; `uncommitted` when changes wait for a commit. */
  async history(filter: { cardId?: string; limit?: number } = {}): Promise<{ commits: BoardLogEntry[]; uncommitted: boolean }> {
    this.assertOpen();
    return this.content.read((r) => ({
      commits: r.listCommits(filter),
      uncommitted: r.hasUncommitted(filter.cardId === undefined ? {} : { cardId: filter.cardId }),
    }));
  }

  /** A full hash, or a unique prefix of at least MIN_COMMIT_PREFIX hex digits. */
  async resolveCommit(ref: string): Promise<CommitLookup> {
    this.assertOpen();
    return this.content.read((r) => r.resolveCommit(ref));
  }

  /** The card as commit `hash` (a full hash) held it; null when it had no row then. */
  async cardAt(cardId: string, hash: string): Promise<CardSnapshot | null> {
    this.assertOpen();
    return this.content.read((r) => r.cardSnapshot(cardId, hash));
  }

  /** Gives the key up while `run` holds it. The row and its fence stay (D5). */
  async release(run: RunToken): Promise<{ released: boolean }> {
    this.assertOpen();
    assertRunToken(run);
    return this.withLeases((l) => l.release(run));
  }

  /**
   * Writes the memory.current the run's sampler read onto `run`'s live lease,
   * where the machine's memory rule reads it. `held: false` once the
   * run has lost its lease; never rejects for that.
   */
  async noteRunUsage(run: RunToken, usage: { memoryCurrentBytes: number }): Promise<{ held: boolean }> {
    this.assertOpen();
    assertRunToken(run);
    if (typeof usage?.memoryCurrentBytes !== "number" || !Number.isFinite(usage.memoryCurrentBytes) || usage.memoryCurrentBytes < 0) {
      throw new TypeError(`memoryCurrentBytes must be a non-negative number, got ${String(usage?.memoryCurrentBytes)}`);
    }
    return this.withLeases((l) => l.noteRunUsage(run, usage, readClock(this.clock)));
  }

  /**
   * Records what one capsule run used. A driver's write, unfenced:
   * it stands whether or not the run's result was applied, and lands in the
   * tick's commit on a deferred board. The row outlives the card.
   */
  async recordRunProfile(input: NewRunProfile): Promise<RunProfile> {
    this.assertOpen();
    if (typeof input !== "object" || input === null) throw new TypeError("recordRunProfile needs a profile");
    for (const key of ["cardId", "stage", "address", "capsuleKey", "runId"] as const) {
      if (typeof input[key] !== "string" || input[key] === "") throw new TypeError(`${key} must be a non-empty string, got ${String(input[key])}`);
    }
    if ((input.memoryPeakBytes === null) === (input.unmeasured === null)) {
      throw new TypeError("a run profile has either measured values or an unmeasured reason");
    }
    if (input.wholeScope !== undefined && input.wholeScope !== null && typeof input.wholeScope !== "boolean") {
      throw new TypeError(`wholeScope must be a boolean or null, got ${String(input.wholeScope)}`);
    }
    if (typeof input.wholeScope === "boolean" && input.unmeasured !== null) {
      throw new TypeError("an unmeasured run profile has no wholeScope");
    }
    if (input.peakCoresMilli !== undefined && input.peakCoresMilli !== null && input.unmeasured !== null) {
      throw new TypeError("an unmeasured run profile has no peakCoresMilli");
    }
    for (const key of ["leftOutProcesses", "leftOutBytes"] as const) {
      if ((input[key] ?? null) !== null && input.unmeasured !== null) throw new TypeError(`an unmeasured run profile has no ${key}`);
    }
    if ((input.leftOutBytes ?? null) !== null && (input.leftOutProcesses ?? null) === null) {
      throw new TypeError("a run profile with leftOutBytes needs leftOutProcesses");
    }
    const resourcesUsed = checkedResourcesUsed(input.resourcesUsed ?? null);
    return this.content.write((tx) => tx.recordRunProfile({ ...input, resourcesUsed }));
  }

  /** The profiles of one stage address and capsule, newest first; `limit` keeps the newest n. */
  async listRunProfiles(filter: { address: string; capsuleKey: string; limit?: number }): Promise<RunProfile[]> {
    this.assertOpen();
    return this.content.read((r) => r.listRunProfiles(filter));
  }

  /** Every run profile on the board, newest first; with `address`, only that address's. */
  async listAllRunProfiles(filter: { address?: string } = {}): Promise<RunProfile[]> {
    this.assertOpen();
    return this.content.read((r) => r.listAllRunProfiles(filter));
  }

  /** Writes the launched run's session id or formation id onto `run`'s live lease. */
  async recordRun(run: RunToken, id: RunId): Promise<{ recorded: boolean }> {
    this.assertOpen();
    assertRunToken(run);
    assertRunId(id);
    return this.withLeases((l) => l.recordRun(run, id, readClock(this.clock)));
  }

  /**
   * Releases every lease past `expires_at`, then appends a `lease-expired`
   * event for each one whose card is on the board, carrying `seized` and the
   * `effect` of `expiryEffect`. Expiry restores; it never resets (0f3a7491
   * D-3): a run's lease that lapsed while its card was idle in its stage stalls
   * the card with a reason and a needs-a-person item (`stalled`), and nothing
   * else changes any card's status, so expiry never clears an item. `actor`
   * names the stall's transition (default `nexus transit`).
   * The lease file commits first: it alone knows what expired, since a holder
   * may heartbeat a lease that is past expiry but not yet released. Ordered by
   * card id and track.
   */
  async expire(opts: { actor?: string } = {}): Promise<ExpiredLease[]> {
    this.assertOpen();
    const actor = opts.actor ?? "nexus transit";
    if (typeof actor !== "string" || actor === "") throw new TypeError("expire needs a non-empty actor");
    let now = 0;
    const expired = await this.withLeases((l) => {
      now = readClock(this.clock);
      return l.expire(now);
    });
    if (expired.length === 0) return [];
    const written = await this.content.write((tx) =>
      expired.map((lease): { eventId: string | null; effect: ExpiryEffect; status: CardStatus | null } => {
        const card = tx.getCard(lease.cardId);
        const effect = expiryEffect(card, lease);
        if (!card) return { eventId: null, effect, status: null };
        const { track, fence, daemonId, sessionId, formationId, scriptId, expiresAt, seized } = lease;
        const { eventId } = tx.appendEvent({
          cardId: lease.cardId,
          kind: "lease-expired",
          payload: { track, fence, daemonId, sessionId, formationId, scriptId, expiresAt, expiredAt: now, seized, effect },
          needsHuman: false,
        });
        if (effect !== "stalled") return { eventId, effect, status: card.status };
        const reason = expiryStallReason(lease);
        const dot = track.indexOf(".");
        const trackPart = dot === -1 ? null : track.slice(dot + 1);
        tx.setCardStatus(lease.cardId, "stalled");
        tx.recordTransition({
          cardId: lease.cardId,
          fromStage: card.stage,
          fromTrack: trackPart,
          toStage: card.stage,
          toTrack: trackPart,
          outcome: "stalled",
          resultSummary: reason,
          actor,
          sessionId,
          formationId,
          scriptId,
        });
        tx.appendEvent({
          cardId: lease.cardId,
          kind: "card-stalled",
          payload: { reason, cause: "lease-expired", track, fence, sessionId, formationId, scriptId },
          needsHuman: true,
          reason,
        });
        return { eventId, effect, status: "stalled" };
      }),
    );
    return expired.map((lease, i) => ({ ...lease, ...written[i] }));
  }

  /**
   * Settles every card waiting in `awaiting` at a stage `rules` names, in one
   * write. A card's wait starts at its latest `card-awaiting` event,
   * or at its last update when it has none. It is confirmed by a later `domain`
   * event of the rule's `confirmedBy` name carrying its card id: it moves to
   * `next` as `idle`, or completes in place when `next` is null. A confirmed card
   * named in its rule's `hold` (admission refused it entry into `next`) is set
   * `complete` in place with a `card-waiting` event and no transition. With no such
   * event and `timeoutSecs` elapsed, it stalls, and only then is `needs_human`
   * raised. A domain event with no card id confirms nothing. A confirmation
   * that would enter `next` more times than its `maxVisits` stalls the card in
   * place instead (`capped`), before `hold` is considered. A card `leave` names,
   * asked in the same write, stays as it is: not confirmed, capped or timed out.
   */
  async settleAwaiting(
    rules: AwaitingRule[],
    actor: string,
    leave: (tx: ContentTx, card: StoredCard) => boolean = () => false,
  ): Promise<SettledAwaiting[]> {
    this.assertOpen();
    if (!Array.isArray(rules)) throw new TypeError("settleAwaiting needs a list of rules");
    if (typeof actor !== "string" || actor === "") throw new TypeError("settleAwaiting needs an actor");
    if (rules.length === 0) return [];
    const byStage = new Map(rules.map((rule) => [rule.stage, rule]));
    const held = new Set(rules.flatMap((rule) => rule.hold ?? []));
    return this.content.write((tx) => {
      const settled: SettledAwaiting[] = [];
      for (const card of tx.listCards({ status: "awaiting" })) {
        const rule = byStage.get(card.stage);
        if (rule === undefined || leave(tx, card)) continue;
        const events = tx.listEvents({ cardId: card.cardId });
        const anchor = awaitingSince(card, events);
        const confirmation = confirmationOf(events, rule.confirmedBy, anchor.eventId);
        if (confirmation !== null) {
          const cap = rule.next?.maxVisits ?? null;
          if (rule.next !== null && cap !== null) {
            const visits = countVisits(card, tx.listTransitions(card.cardId)).byStage[rule.next.stage] ?? 0;
            if (visits >= cap) {
              const reason = visitCapReason(rule.next.stage, visits, cap, `confirmed by "${rule.confirmedBy}"`);
              tx.setCardStatus(card.cardId, "stalled");
              tx.recordTransition({
                cardId: card.cardId,
                fromStage: card.stage,
                toStage: card.stage,
                outcome: "stalled",
                resultSummary: reason,
                actor,
              });
              tx.appendEvent({
                cardId: card.cardId,
                kind: "card-stalled",
                payload: { reason, cap: { stage: rule.next.stage, visits, maxVisits: cap, to: rule.next.stage } },
                needsHuman: true,
                reason,
              });
              settled.push({
                kind: "capped",
                cardId: card.cardId,
                number: card.number,
                stage: card.stage,
                to: rule.next.stage,
                visits,
                maxVisits: cap,
                reason,
              });
              continue;
            }
          }
          if (rule.next !== null && held.has(card.cardId)) {
            tx.setCardStatus(card.cardId, "complete");
            tx.appendEvent({
              cardId: card.cardId,
              kind: "card-waiting",
              payload: { from: card.stage, to: rule.next.stage, confirmedBy: rule.confirmedBy, confirmationEventId: confirmation.eventId },
              needsHuman: false,
            });
            settled.push({
              kind: "confirmed",
              cardId: card.cardId,
              number: card.number,
              stage: card.stage,
              to: null,
              eventId: confirmation.eventId,
              waiting: true,
            });
            continue;
          }
          const to = rule.next?.stage ?? null;
          if (rule.next !== null) {
            tx.moveCard(card.cardId, { stage: rule.next.stage, position: positionFor(tx, rule.next.stage, rule.next.position) });
            tx.setCardStatus(card.cardId, "idle");
          } else {
            tx.setCardStatus(card.cardId, "complete");
          }
          tx.recordTransition({ cardId: card.cardId, fromStage: card.stage, toStage: to, outcome: "advanced", actor });
          tx.appendEvent({
            cardId: card.cardId,
            kind: "card-advanced",
            payload: { from: card.stage, to, confirmedBy: rule.confirmedBy, confirmationEventId: confirmation.eventId },
            needsHuman: false,
          });
          settled.push({
            kind: "confirmed",
            cardId: card.cardId,
            number: card.number,
            stage: card.stage,
            to,
            eventId: confirmation.eventId,
            waiting: false,
          });
          continue;
        }
        const now = tx.now();
        const waitedMs = now - anchor.at;
        if (awaitingTimedOut(anchor.at, rule.timeoutSecs, now)) {
          const reason = `no "${rule.confirmedBy}" event in ${rule.timeoutSecs}s`;
          tx.setCardStatus(card.cardId, "stalled");
          tx.recordTransition({
            cardId: card.cardId,
            fromStage: card.stage,
            toStage: card.stage,
            outcome: "stalled",
            resultSummary: reason,
            actor,
          });
          tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", payload: { reason }, needsHuman: true, reason });
          settled.push({ kind: "timed-out", cardId: card.cardId, number: card.number, stage: card.stage, waitedMs });
        }
      }
      return settled;
    });
  }

  // ── Subscriptions (lease file only; src/transit/subscriptions/) ──────────

  /**
   * Registers a subscriber, or replaces the door and events of the one named
   * `name`. A new subscriber's cursor is `registrationEventId`, the
   * `subscriber-registered` event the command wrote, so it is sent the events
   * stored after it. A replaced one keeps its cursor, counters and pending
   * deliveries, which go to the new door.
   */
  async subscribe(input: {
    name: string;
    door: string;
    events: readonly string[];
    actor: string;
    registrationEventId: string;
    /** Registered with `--operator`; absent or false clears the mark. */
    operator?: boolean;
  }): Promise<{ subscriber: Subscriber; replaced: boolean }> {
    this.assertOpen();
    this.assertHome();
    if (typeof input?.name !== "string" || input.name === "") throw new TypeError("subscribe needs a name");
    if (typeof input.door !== "string" || input.door === "") throw new TypeError("subscribe needs a door");
    if (!Array.isArray(input.events) || input.events.some((k) => typeof k !== "string")) throw new TypeError("subscribe needs a list of event kinds");
    if (typeof input.actor !== "string" || input.actor.trim() === "") throw new TypeError("subscribe needs an actor");
    if (typeof input.registrationEventId !== "string" || !input.registrationEventId.startsWith("evt_")) {
      throw new TypeError(`subscribe needs the registration's event id, got ${String(input.registrationEventId)}`);
    }
    return this.withLeases((l) => l.subscriptions.subscribe(input, readClock(this.clock)));
  }

  /** Removes the subscriber and drops its pending deliveries; `removed` null when there was none. */
  async unsubscribe(name: string): Promise<{ removed: Subscriber | null; dropped: number }> {
    this.assertOpen();
    this.assertHome();
    return this.withLeases((l) => l.subscriptions.unsubscribe(name));
  }

  /** Every subscriber with its delivery record, by name. */
  async listSubscribers(): Promise<SubscriberState[]> {
    this.assertOpen();
    return this.withLeases((l) => l.subscriptions.listSubscribers());
  }

  /**
   * Queues `rows` for `name`, each due now and each at most once by delivery id,
   * and moves its cursor to `cursor`, in one lease transaction. Nothing when the
   * subscriber is gone. Resolves with the number of rows inserted.
   */
  async queueDeliveries(name: string, rows: readonly NewDelivery[], cursor: string | null): Promise<number> {
    this.assertOpen();
    return this.withLeases((l) => l.subscriptions.queueDeliveries(name, rows, cursor, readClock(this.clock)));
  }

  /** The head of `name`'s queue, with its current door; null when empty or gone. */
  async nextDelivery(name: string): Promise<QueuedDelivery | null> {
    this.assertOpen();
    return this.withLeases((l) => l.subscriptions.nextDelivery(name));
  }

  /** The door accepted the delivery as `taskId`: its row is deleted and the subscriber's streak ends. A vanished row is a no-op. */
  async markDelivered(name: string, deliveryId: string, taskId: string | null): Promise<{ delivered: boolean }> {
    this.assertOpen();
    return this.withLeases((l) => l.subscriptions.markDelivered(name, deliveryId, taskId, readClock(this.clock)));
  }

  /** An attempt failed; the head is next tried at `nextAttemptAt`. Resolves with the streak's attempts (0 for a vanished row). */
  async markDeliveryFailed(name: string, deliveryId: string, error: string, nextAttemptAt: number): Promise<number> {
    this.assertOpen();
    return this.withLeases((l) => l.subscriptions.markDeliveryFailed(name, deliveryId, error, nextAttemptAt, readClock(this.clock)));
  }

  /** The failure streaks and recoveries the subscription pass has still to write to the board's log. */
  async streakNotes(): Promise<StreakNote[]> {
    this.assertOpen();
    return this.withLeases((l) => l.subscriptions.streakNotes());
  }

  /** The pass wrote `note`'s event. */
  async clearStreakNote(note: StreakNote): Promise<void> {
    this.assertOpen();
    return this.withLeases((l) => l.subscriptions.clearStreakNote(note));
  }

  /**
   * `write`, committed only while `run` is the live holder of its key: every
   * attempt holds the lease file's write lock from before the content
   * transaction begins until after it ends. When `run` has lost the key, rejects
   * with BoardStaleFenceError without calling `fn` and with nothing written.
   */
  async writeFenced<T>(run: RunToken, fn: (tx: ContentTx) => T): Promise<T> {
    this.assertOpen();
    assertRunToken(run);
    return this.content.write(fn, { guard: this.leases.fenceGuard(run) });
  }

  /**
   * Commits every content change not yet committed, as one commit of the
   * board's history named by this board's `history` action and actor; null
   * when nothing was pending. A driver calls it once per tick.
   */
  async commitPending(): Promise<BoardCommit | null> {
    this.assertOpen();
    return this.content.commitPending();
  }

  /** Collects the content file's garbage once; null when another process holds the board. */
  async collectGarbage(): Promise<GcResult | null> {
    this.assertOpen();
    return this.content.collectGarbage();
  }

  /** True once `close` has been called. */
  get closed(): boolean {
    return this.closing !== null;
  }

  /** `[content, leases]` */
  async describeSchema(): Promise<SchemaReport> {
    this.assertOpen();
    return [this.content.describeSchema(), this.leases.describeSchema()];
  }

  /** Waits for queued writes, then closes both files. Idempotent. */
  close(): Promise<void> {
    if (!this.closing) {
      this.closing = this.content.close().finally(() => this.leases.close());
    }
    return this.closing;
  }
}

// ── readiness records ───────────────────────────────────────────────────────

const VERDICTS = new Set(["ready", "refused", "unchecked"]);

/** A profile's `resourcesUsed`, copied: null, or one entry or more, each with at least one limit. Throws a TypeError for anything else. */
function checkedResourcesUsed(value: unknown): MemberResources[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length === 0) throw new TypeError("resourcesUsed must be a non-empty array or null");
  return value.map((entry: unknown) => {
    if (!isRecord(entry) || (entry.member !== null && typeof entry.member !== "string")) {
      throw new TypeError("resourcesUsed needs a member, a string or null, in each entry");
    }
    const used = parseResourcesUsed(entry.used);
    if (Object.keys(used).length === 0) throw new TypeError("resourcesUsed has an entry with no limit");
    return { member: entry.member, used };
  });
}

function isFinding(v: unknown): v is ReadinessFinding {
  if (typeof v !== "object" || v === null) return false;
  const f = v as Record<string, unknown>;
  return (
    typeof f.code === "string" &&
    typeof f.block === "string" &&
    (f.subject === null || typeof f.subject === "string") &&
    typeof f.message === "string" &&
    typeof f.fix === "string"
  );
}

/** The stored payload of record `i`, or a TypeError naming what is wrong with it. */
function readinessPayload(r: StageReadinessInput, i: number, actor: string): Record<string, unknown> {
  const bad = (what: string) => new TypeError(`readiness record ${i}: ${what}`);
  if (typeof r !== "object" || r === null) throw bad("is not an object");
  for (const key of ["address", "stage", "host", "capsule"] as const) {
    if (typeof r[key] !== "string" || r[key] === "") throw bad(`${key} must be non-empty text`);
  }
  if (r.track !== null && typeof r.track !== "string") throw bad("track must be text or null");
  if (!VERDICTS.has(r.verdict)) throw bad(`verdict must be ready, refused or unchecked, got ${JSON.stringify(r.verdict)}`);
  if (!Array.isArray(r.errors) || !r.errors.every(isFinding)) throw bad("errors must be { code, block, subject, message, fix } findings");
  if (!Number.isSafeInteger(r.warnings) || r.warnings < 0) throw bad("warnings must be a count");
  if (r.reason !== null && typeof r.reason !== "string") throw bad("reason must be text or null");
  return {
    address: r.address,
    stage: r.stage,
    track: r.track,
    host: r.host,
    verdict: r.verdict,
    capsule: r.capsule,
    errors: r.errors.map((f) => ({ code: f.code, block: f.block, subject: f.subject, message: f.message, fix: f.fix })),
    warnings: r.warnings,
    reason: r.reason,
    actor,
  };
}

/** A `stage-readiness` event as a record; null when its payload is not one. */
function readinessRecordOf(event: BoardEvent): StageReadinessRecord | null {
  const p = event.payload as Record<string, unknown> | null;
  if (typeof p !== "object" || p === null) return null;
  if (typeof p.address !== "string" || typeof p.stage !== "string" || typeof p.host !== "string" || typeof p.capsule !== "string") return null;
  if (typeof p.verdict !== "string" || !VERDICTS.has(p.verdict)) return null;
  return {
    address: p.address,
    stage: p.stage,
    track: typeof p.track === "string" ? p.track : null,
    host: p.host,
    verdict: p.verdict as StageReadinessRecord["verdict"],
    capsule: p.capsule,
    errors: Array.isArray(p.errors) ? p.errors.filter(isFinding) : [],
    warnings: typeof p.warnings === "number" ? p.warnings : 0,
    reason: typeof p.reason === "string" ? p.reason : null,
    actor: typeof p.actor === "string" ? p.actor : event.actor,
    eventId: event.eventId,
    at: event.at,
  };
}

/** A `preset-content-recorded` event as a record; null when its payload is not one. */
function presetContentOf(event: BoardEvent): PresetContentRecord | null {
  const p = event.payload as Record<string, unknown> | null;
  if (typeof p !== "object" || p === null || typeof p.host !== "string" || typeof p.digest !== "string") return null;
  const files = Array.isArray(p.files)
    ? p.files.flatMap((f) => {
        const r = f as Record<string, unknown> | null;
        return r !== null && typeof r === "object" && typeof r.path === "string"
          ? [{ path: r.path, sha256: typeof r.sha256 === "string" ? r.sha256 : null }]
          : [];
      })
    : [];
  return { host: p.host, digest: p.digest, files, actor: typeof p.actor === "string" ? p.actor : event.actor, eventId: event.eventId, at: event.at };
}
