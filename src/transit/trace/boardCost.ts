import type { BoardEvent, BoardService, Card, Transition } from "../board/index.js";
import type { CardRef } from "../cards/index.js";
import { runsCost, type CardRuns, type RunsCost } from "./cost.js";
import { cardRunRecords, RUN_EVENT_KINDS, type CardRunRecord } from "./runs.js";
import { readTraceSummary, type TraceSummary } from "./traceFile.js";

// What a board's runs spent, read the way `nexus transit cost` reads it: every card,
// archived ones included, each run's sessions summed from their trace.jsonl files.

/** One card with its numbered runs and its transitions, as `cost` reads them. */
export interface CostCard {
  card: Card;
  records: CardRunRecord[];
  transitions: Transition[];
}

/** The card `ref` names (null when there is none), or every card on the board, archived ones included, by number. */
export async function readCostCards(board: BoardService, ref: CardRef | null): Promise<CostCard[] | null> {
  if (ref !== null) {
    const card = await board.findCard(ref);
    if (card === null) return null;
    const [events, transitions] = await Promise.all([board.listEvents({ cardId: card.cardId, kinds: RUN_EVENT_KINDS }), board.listTransitions(card.cardId)]);
    return [{ card, records: cardRunRecords(events, []), transitions }];
  }
  const cards = [...(await board.listCards({ includeArchived: true }))].sort((a, b) => a.number - b.number);
  const events = await board.listEvents({ kinds: RUN_EVENT_KINDS });
  const byCard = new Map<string, BoardEvent[]>();
  for (const event of events) {
    if (event.cardId === null) continue;
    let list = byCard.get(event.cardId);
    if (list === undefined) {
      list = [];
      byCard.set(event.cardId, list);
    }
    list.push(event);
  }
  const out: CostCard[] = [];
  for (const card of cards) {
    out.push({ card, records: cardRunRecords(byCard.get(card.cardId) ?? [], []), transitions: await board.listTransitions(card.cardId) });
  }
  return out;
}

/** The whole board's cost, as `nexus transit cost` sums it. `read` defaults to reading each session's trace.jsonl. */
export async function boardRunsCost(board: BoardService, read: (recordsDir: string) => Promise<TraceSummary> = readTraceSummary): Promise<RunsCost> {
  const cards = (await readCostCards(board, null))!;
  const runs: CardRuns[] = cards.map((c) => ({ card: c.card.number, records: c.records }));
  return runsCost(runs, read);
}
