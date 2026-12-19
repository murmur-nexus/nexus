import type { BoardEvent, BoardService, NewDelivery, NewEvent, Report, StreakNote } from "../board/index.js";
import type { Preset } from "../preset/index.js";
import { formatAge, type TickEntry, type TickReport } from "../run/index.js";
import { CAPACITY_HELD_EVENT, standingCapacityHold } from "./capacityHold.js";
import { eventForSubscriber, subscriptionEventsOf } from "./classify.js";
import type { SubscriptionCard, SubscriptionEvent } from "./types.js";
import { errorMessage } from "../../util.js";

// The subscription pass: run by every driver after each tick and drain
// (src/transit/run/loop.ts), after notify and before the tick's commit. It
// writes the board events only a driver knows about (a preset reload, a
// capacity hold, a delivery streak), then classifies the events each
// subscriber has not seen and queues those it asked for in the lease file, with
// its cursor, in one lease transaction. Sending is the deliverer's: the pass
// only kicks it, so a subscriber never delays a tick.

export interface SubscriptionFeedOptions {
  board: BoardService;
  /** The board's project directory: `SubscriptionEvent.board`. */
  projectDir: string;
  /** The preset in force at creation; not a reload. */
  preset: Preset;
  /** The driver's daemon id: the `actor` of the events the pass writes. */
  daemonId: string;
  /** Starts the deliverer; called after every pass that found a subscriber, never awaited. */
  kick: () => void;
}

export interface SubscriptionFeed {
  /** Classifies with `preset` from now on, and writes one `preset-reloaded` for it at the next pass. */
  usePreset(preset: Preset, warnings?: readonly unknown[]): void;
  /** Never rejects: a failure is one warning entry, stage `subscribers`, and no cursor moves past what was not queued. */
  pass(report: TickReport): Promise<TickEntry[]>;
}

const HOST_CEILINGS_EXCLUDED: ReadonlySet<string> = new Set(["stage", "project"]);

function firstLine(s: string): string {
  return s.split(/\r?\n/)[0];
}

type CapacityHold = Extract<TickEntry, { kind: "waiting" }>;

/** The entry the driver prints for a streak note it logged. */
function subscriberEntry(note: StreakNote): TickEntry {
  if (note.which === "failed") {
    return {
      kind: "subscriber",
      name: note.name,
      door: note.door,
      state: "failing",
      detail: `delivery to ${note.door} failed: ${firstLine(note.lastError ?? "no reason given")}; retrying with backoff`,
    };
  }
  return {
    kind: "subscriber",
    name: note.name,
    door: note.door,
    state: "recovered",
    detail: `delivered to ${note.door} after failing for ${formatAge(note.at - note.since)}`,
  };
}

export function createSubscriptionFeed(opts: SubscriptionFeedOptions): SubscriptionFeed {
  const { board, projectDir, daemonId, kick } = opts;
  let preset = opts.preset;
  /** The reload to log at the next pass, written once. */
  let pendingReload: { file: string; stages: string[]; warnings: number } | null = null;

  /** The capacity holds in `report` that start a streak: host ceilings only, one per card and address. */
  async function newCapacityHolds(report: TickReport): Promise<CapacityHold[]> {
    const holds: CapacityHold[] = [];
    const seen = new Set<string>();
    for (const entry of report.entries) {
      if (entry.kind !== "waiting" || entry.point !== "dispatch" || entry.rule !== "capacity") continue;
      if (entry.wait.ceiling !== undefined && HOST_CEILINGS_EXCLUDED.has(entry.wait.ceiling)) continue;
      const key = `${entry.cardId}\n${entry.address}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (standingCapacityHold(await board.listEvents({ cardId: entry.cardId }), entry.address) !== null) continue;
      holds.push(entry);
    }
    return holds;
  }

  /** Step 1: the driver's own events, in one write; then each note is cleared and printed. */
  async function writeDriverEvents(report: TickReport): Promise<TickEntry[]> {
    const reload = pendingReload;
    const holds = await newCapacityHolds(report);
    const notes = await board.streakNotes();
    if (reload === null && holds.length === 0 && notes.length === 0) return [];
    await board.write((tx) => {
      if (reload !== null) {
        tx.appendEvent({ cardId: null, kind: "preset-reloaded", payload: { ...reload, actor: daemonId }, needsHuman: false });
      }
      for (const hold of holds) {
        if (tx.getCard(hold.cardId) === null) continue;
        tx.appendEvent({
          cardId: hold.cardId,
          kind: CAPACITY_HELD_EVENT,
          payload: { address: hold.address, rule: "capacity", ceiling: hold.wait.ceiling ?? null, reason: hold.reason, actor: daemonId },
          needsHuman: false,
        });
      }
      for (const note of notes) {
        const cardId = note.cardId !== null && tx.getCard(note.cardId) !== null ? note.cardId : null;
        const event: NewEvent =
          note.which === "failed"
            ? {
                cardId,
                kind: "subscriber-delivery-failed",
                payload: { name: note.name, door: note.door, deliveryId: note.deliveryId, error: note.lastError, attempts: note.attempts, since: note.since },
                needsHuman: false,
              }
            : {
                cardId,
                kind: "subscriber-delivery-recovered",
                payload: { name: note.name, door: note.door, failedForMs: Math.max(0, note.at - note.since), attempts: note.attempts },
                needsHuman: false,
              };
        tx.appendEvent(event);
      }
    });
    if (reload !== null && pendingReload === reload) pendingReload = null;
    const entries: TickEntry[] = [];
    for (const note of notes) {
      await board.clearStreakNote(note);
      entries.push(subscriberEntry(note));
    }
    return entries;
  }

  /** Steps 2 to 4: classify each subscriber's unseen events, queue what it asked for with its cursor, kick the deliverer. */
  async function queueForSubscribers(): Promise<void> {
    const subscribers = await board.listSubscribers();
    if (subscribers.length === 0) return;
    const cursors = subscribers.map((s) => s.cursor);
    const lowest = cursors.includes(null) ? null : cursors.reduce((a, b) => (b! < a! ? b : a));
    const events = await board.listEvents(lowest === null ? {} : { after: lowest });

    const cards = new Map<string, SubscriptionCard | null>();
    const reports = new Map<string, Report[]>();
    const classified = new Map<string, SubscriptionEvent[]>();
    const current = preset;

    const cardOf = async (cardId: string): Promise<SubscriptionCard | null> => {
      if (cards.has(cardId)) return cards.get(cardId)!;
      const card = await board.findCard({ cardId });
      let found: SubscriptionCard;
      if (card !== null) found = { cardId, number: card.number, title: card.title, stage: card.stage };
      else found = { cardId, number: (await board.deletedCard(cardId))?.number ?? null, title: null, stage: null };
      cards.set(cardId, found);
      return found;
    };
    const summaryOf = async (cardId: string, reportId: unknown): Promise<string | null> => {
      if (typeof reportId !== "string") return null;
      let list = reports.get(cardId);
      if (list === undefined) {
        list = await board.listReports(cardId);
        reports.set(cardId, list);
      }
      return list.find((r) => r.reportId === reportId)?.summary ?? null;
    };
    const classify = async (event: BoardEvent): Promise<SubscriptionEvent[]> => {
      let found = classified.get(event.eventId);
      if (found !== undefined) return found;
      const card = event.cardId === null ? null : await cardOf(event.cardId);
      const reportSummary =
        event.kind === "card-reported" && event.cardId !== null
          ? await summaryOf(event.cardId, (event.payload as { reportId?: unknown } | null)?.reportId)
          : null;
      found = subscriptionEventsOf(event, { preset: current, board: projectDir, card, reportSummary });
      classified.set(event.eventId, found);
      return found;
    };

    for (const subscriber of subscribers) {
      const unseen = subscriber.cursor === null ? events : events.filter((e) => e.eventId > subscriber.cursor!);
      if (unseen.length === 0) continue;
      const wanted = new Set<string>(subscriber.events);
      const rows: NewDelivery[] = [];
      for (const event of unseen) {
        for (const classified of await classify(event)) {
          if (!wanted.has(classified.kind)) continue;
          const e = eventForSubscriber(classified, subscriber);
          if (e === null) continue;
          rows.push({ deliveryId: e.id, eventId: event.eventId, cardId: e.card?.cardId ?? null, body: JSON.stringify(e) });
        }
      }
      await board.queueDeliveries(subscriber.name, rows, unseen[unseen.length - 1].eventId);
    }
    kick();
  }

  return {
    usePreset(next, warnings) {
      preset = next;
      pendingReload = { file: next.file, stages: next.stages.map((s) => s.name), warnings: warnings?.length ?? 0 };
    },
    async pass(report) {
      const entries: TickEntry[] = [];
      try {
        entries.push(...(await writeDriverEvents(report)));
        await queueForSubscribers();
      } catch (err) {
        entries.push({ kind: "warning", stage: "subscribers", message: `the subscription pass failed: ${errorMessage(err)}` });
      }
      return entries;
    },
  };
}
