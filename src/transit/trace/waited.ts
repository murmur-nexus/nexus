import { isTerminalStage } from "../admission/index.js";
import { isEntry, type Card, type Transition } from "../board/index.js";
import type { Preset } from "../preset/index.js";
import { trackBelongsTo } from "../run/select.js";
import type { CardRunRecord } from "./runs.js";

// The time cards spent at a stage while nothing ran there: waiting on dependencies,
// holds, capacity, gates or a person. A card's stays come from its transitions; each
// stay at a non-terminal stage minus the runs there is what it waited. Pure: the
// board is read by the caller.

/** One stay of a card at a stage: from the transition that entered it to the next one that entered a stage. */
interface Stay {
  stage: string;
  start: number;
  end: number;
}

export interface StayWait extends Stay {
  /** The stay's length minus the time a run at its stage was going; never below 0. */
  waitedMs: number;
}

interface StageWait {
  stage: string;
  visits: number;
  waitedMs: number;
  /** `Math.round(waitedMs / visits)`. */
  averageMs: number;
}

export interface Waiting {
  /** In preset stage order, then stages not in the preset in order of first visit; a stage with no visits is left out. */
  stages: StageWait[];
  visits: number;
  waitedMs: number;
}

/**
 * The card's stays, oldest first. The first is at its origin (the first transition's
 * `fromStage`, else its stage) from `createdAt`; each `isEntry` transition opens the
 * next. A transition that enters nothing (a stall, a same-place row) ends no stay. The
 * last stay ends at `archivedAt`, else at `now`. A null origin has no stay.
 */
export function cardStays(card: Pick<Card, "stage" | "createdAt" | "archivedAt">, transitions: readonly Transition[], now: number): Stay[] {
  const stays: Stay[] = [];
  let open: { stage: string | null; start: number } = {
    stage: transitions.length === 0 ? card.stage : transitions[0].fromStage,
    start: card.createdAt,
  };
  for (const t of transitions) {
    if (!isEntry(t)) continue;
    if (open.stage !== null) stays.push({ stage: open.stage, start: open.start, end: Math.max(open.start, t.at) });
    open = { stage: t.toStage, start: t.at };
  }
  if (open.stage !== null) {
    const end = card.archivedAt ?? now;
    stays.push({ stage: open.stage, start: open.start, end: Math.max(open.start, end) });
  }
  return stays;
}

/** The total length of the union of `intervals` (each `[start, end]`, end ≥ start). */
export function unionLength(intervals: readonly (readonly [number, number])[]): number {
  const sorted = [...intervals].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let curStart: number | null = null;
  let curEnd = 0;
  for (const [a, b] of sorted) {
    if (curStart === null || a > curEnd) {
      if (curStart !== null) total += curEnd - curStart;
      curStart = a;
      curEnd = b;
    } else if (b > curEnd) curEnd = b;
  }
  if (curStart !== null) total += curEnd - curStart;
  return total;
}

/**
 * The card's stays at non-terminal stages, each with what it waited: its length minus
 * the union of the runs at that stage (`trackBelongsTo`) that started inside it, each
 * from its start to its end (or the stay's end when none is recorded), clipped to the stay.
 */
export function cardWaits(
  preset: Preset,
  card: Pick<Card, "stage" | "createdAt" | "archivedAt">,
  transitions: readonly Transition[],
  records: readonly Pick<CardRunRecord, "address" | "startedAt" | "endedAt">[],
  now: number,
): StayWait[] {
  const out: StayWait[] = [];
  for (const stay of cardStays(card, transitions, now)) {
    if (isTerminalStage(preset, stay.stage)) continue;
    const ran: [number, number][] = [];
    for (const r of records) {
      if (!trackBelongsTo(r.address, stay.stage)) continue;
      if (r.startedAt < stay.start || r.startedAt >= stay.end) continue;
      ran.push([r.startedAt, Math.min(r.endedAt ?? stay.end, stay.end)]);
    }
    out.push({ ...stay, waitedMs: Math.max(0, stay.end - stay.start - unionLength(ran)) });
  }
  return out;
}

/** The sum of the waits per stage, over every card's stays (each list oldest first, cards in number order). */
export function waitingOf(preset: Pick<Preset, "stages">, cards: readonly (readonly StayWait[])[]): Waiting {
  const byStage = new Map<string, { visits: number; waitedMs: number; first: number }>();
  for (const stays of cards) {
    for (const s of stays) {
      const at = byStage.get(s.stage);
      if (at === undefined) byStage.set(s.stage, { visits: 1, waitedMs: s.waitedMs, first: s.start });
      else {
        at.visits += 1;
        at.waitedMs += s.waitedMs;
        at.first = Math.min(at.first, s.start);
      }
    }
  }
  const presetOrder = new Map(preset.stages.map((s, i) => [s.name, i]));
  const names = [...byStage.keys()].sort((a, b) => {
    const ia = presetOrder.get(a);
    const ib = presetOrder.get(b);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return byStage.get(a)!.first - byStage.get(b)!.first;
  });
  const stages = names.map((stage) => {
    const s = byStage.get(stage)!;
    return { stage, visits: s.visits, waitedMs: s.waitedMs, averageMs: Math.round(s.waitedMs / s.visits) };
  });
  return {
    stages,
    visits: stages.reduce((n, s) => n + s.visits, 0),
    waitedMs: stages.reduce((n, s) => n + s.waitedMs, 0),
  };
}

/** The sum of a card's waits. */
export const waitedMsOf = (stays: readonly StayWait[]): number => stays.reduce((n, s) => n + s.waitedMs, 0);
