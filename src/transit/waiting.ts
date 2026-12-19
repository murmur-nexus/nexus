import fs from "node:fs";

import { isTerminalStage } from "./admission/index.js";
import {
  awaitingSince,
  awaitingTimedOut,
  confirmationOf,
  isEntry,
  type BoardEvent,
  type BoardService,
  type Card,
  type Transition,
} from "./board/index.js";
import { shellQuote } from "./host/shell.js";
import { PresetLoadError, loadPreset, renderUnblockCommand, type Preset, type Unblock } from "./preset/index.js";
import { formatAge, formatInterval, utcMinute } from "./run/index.js";

// The cards waiting on a person that no needs_human item names (the needs
// list's waiting cards, ./needs.ts, and `status --json`'s `waitingOnPerson`):
// cards no run will move. A card idle at a stage where nothing
// runs, which a run moved it to, waits for `nexus transit mv`; a card
// `awaiting` waits for its stage's confirming event. A card a person placed
// (import, mv, skip, a reverse), one resting in the first stage (intake) and
// one at a terminal stage wait on nobody. Everything here but `readWaiting` is
// pure, and nothing raises or clears needs_human.

export interface WaitingFacts {
  card: Card;
  /** The card's transitions, oldest first. */
  transitions: readonly Transition[];
  events: readonly BoardEvent[];
}

/** Every waiting card carries its stage's own `unblock` (null when the stage has none), for the line that says what moves it on. */
type WaitingCard =
  | { kind: "manual"; card: Card; since: number; next: string; unblock: Unblock | null }
  | {
      kind: "awaiting";
      card: Card;
      since: number;
      unblock: Unblock | null;
      confirmedBy: string;
      timeoutSecs: number | null;
      confirmedAt: number | null;
      /** The stage's confirm_check interval; null when the stage has no check. */
      checkEverySecs: number | null;
    }
  | { kind: "unconfirmable"; card: Card; since: number; next: string | null; unblock: Unblock | null };

export type WaitingSection = { computed: true; cards: WaitingCard[] } | { computed: false; why: string };

/**
 * The run's move that put the card where it is: its latest entry, when that
 * entry landed in the card's stage and is `advanced` or `routed`. Null when a
 * person's move (`manual`, `skipped`, `reversed`) is the latest entry, or the
 * card has never moved.
 */
export function automaticEntry(card: Pick<Card, "stage">, transitions: readonly Transition[]): Transition | null {
  let latest: Transition | null = null;
  for (const t of transitions) if (isEntry(t)) latest = t;
  if (latest === null || latest.toStage !== card.stage) return null;
  return latest.outcome === "advanced" || latest.outcome === "routed" ? latest : null;
}

/**
 * Whether the card could be waiting on a person, before the preset is read:
 * not archived, not running, no open needs_human item (`open` holds those
 * cards' ids), and either idle after a run's move or awaiting.
 */
export function mayBeWaiting(facts: WaitingFacts, open: ReadonlySet<string>): boolean {
  const { card } = facts;
  if (card.archivedAt !== null || card.running || open.has(card.cardId)) return false;
  if (card.status === "awaiting") return true;
  return card.status === "idle" && automaticEntry(card, facts.transitions) !== null;
}

/**
 * The candidates that wait on a person under `preset`, by `since`, then card
 * number. The confirming event and its timeout are the preset's, as the tick
 * engine settles with it, not the ones `card-awaiting` recorded.
 */
export function findWaiting(preset: Preset, facts: readonly WaitingFacts[]): WaitingCard[] {
  const out: WaitingCard[] = [];
  for (const { card, transitions, events } of facts) {
    const stage = preset.stages.find((s) => s.name === card.stage);
    const following = stage === undefined ? null : (preset.stages[stage.index + 1]?.name ?? null);
    const unblock = stage?.unblock ?? null;
    if (card.status === "idle") {
      if (stage === undefined || stage.work.kind !== "none" || stage.index === 0 || isTerminalStage(preset, stage.name)) continue;
      const entry = automaticEntry(card, transitions);
      // A stage that is not terminal always has a following stage.
      if (entry !== null) out.push({ kind: "manual", card, since: entry.at, next: following!, unblock });
    } else if (card.status === "awaiting") {
      const anchor = awaitingSince(card, events);
      if (stage === undefined || stage.advanceOn !== "external_confirmation" || stage.confirmedBy === null) {
        out.push({ kind: "unconfirmable", card, since: anchor.at, next: following, unblock });
        continue;
      }
      out.push({
        kind: "awaiting",
        card,
        since: anchor.at,
        unblock,
        confirmedBy: stage.confirmedBy,
        timeoutSecs: stage.confirmationTimeoutSecs,
        confirmedAt: confirmationOf(events, stage.confirmedBy, anchor.eventId)?.at ?? null,
        checkEverySecs: stage.confirmCheck?.everySecs ?? null,
      });
    }
  }
  return out.sort((a, b) => a.since - b.since || a.card.number - b.card.number);
}

/** The stage's unblock commands filled in for the card, then `mv` unless the block hides it, joined by `; or `. */
function moveOnList(w: { card: Card; unblock: Unblock | null }, mv: string): string {
  const commands = (w.unblock?.commands ?? []).map((c) => renderUnblockCommand(c, w.card));
  if (!w.unblock?.hide.includes("mv") && !commands.includes(mv)) commands.push(mv);
  return commands.join("; or ");
}

/** The line `status` prints under a waiting card: what moves it on. */
export function waitingDetail(w: WaitingCard, now: number): string {
  const { card } = w;
  switch (w.kind) {
    case "manual":
      return `"${card.stage}" runs nothing and moves on by hand: ${moveOnList(w, `nexus transit ${shellQuote(["mv", String(card.number), w.next])}`)}`;
    case "unconfirmable": {
      const mv = `nexus transit ${w.next === null ? `mv ${card.number} <stage>` : shellQuote(["mv", String(card.number), w.next])}`;
      const head = `nothing confirms it: "${card.stage}" does not advance on external_confirmation in this preset;`;
      return w.unblock === null ? `${head} ${mv} moves it by hand` : `${head} to move it: ${moveOnList(w, mv)}`;
    }
    case "awaiting": {
      const event = `"${w.confirmedBy}" event`;
      if (w.confirmedAt !== null) return `a ${event} arrived ${utcMinute(w.confirmedAt)}; the next tick moves it on`;
      const waits = `waits for a ${event}${w.checkEverySecs === null ? "" : `, checked every ${formatInterval(w.checkEverySecs)} by confirm_check`}`;
      if (w.timeoutSecs === null) return `${waits}; no confirmation_timeout`;
      const timeout = formatAge(w.timeoutSecs * 1000);
      if (awaitingTimedOut(w.since, w.timeoutSecs, now)) return `no ${event} in ${timeout}; the next tick stalls it`;
      const left = w.timeoutSecs * 1000 - (now - w.since);
      return `${waits}; times out in ${formatAge(left)} (confirmation_timeout ${timeout})`;
    }
  }
}

/** The board's candidates: cards idle or awaiting that pass `mayBeWaiting`, each with its transitions and events. */
export async function readWaitingFacts(board: BoardService): Promise<WaitingFacts[]> {
  const open = new Set((await board.needsHuman()).map((item) => item.cardId));
  const candidates: WaitingFacts[] = [];
  for (const card of await board.listCards()) {
    if (card.status !== "idle" && card.status !== "awaiting") continue;
    const facts: WaitingFacts = {
      card,
      transitions: await board.listTransitions(card.cardId),
      events: await board.listEvents({ cardId: card.cardId }),
    };
    if (mayBeWaiting(facts, open)) candidates.push(facts);
  }
  return candidates;
}

/** The preset `status` reads, or why it could not be read. */
export type StatusPreset = { ok: true; preset: Preset } | { ok: false; why: string };

/**
 * The preset at `presetFile`, loaded with every roster admitted, so no `mur`
 * runs. A missing or invalid preset is returned as `ok: false` with the words
 * `status` prints, not thrown; any other error is thrown.
 */
export async function readStatusPreset(presetFile: string): Promise<StatusPreset> {
  if (!fs.existsSync(presetFile)) return { ok: false, why: `no preset at ${presetFile}; name one with --preset` };
  try {
    return { ok: true, preset: (await loadPreset(presetFile)).preset };
  } catch (err) {
    if (err instanceof PresetLoadError) return { ok: false, why: `the preset ${presetFile} did not load` };
    throw err;
  }
}

/**
 * Reads the board's candidates, then, only when there is one, the preset:
 * from `opts.preset` when given (so `status` reads it once for every section),
 * else `readStatusPreset(opts.presetFile)`. Null with no candidate. A missing
 * or invalid preset is reported in the section, not thrown. Writes nothing.
 */
export async function readWaiting(
  board: BoardService,
  opts: { presetFile: string; preset?: () => Promise<StatusPreset> },
): Promise<WaitingSection | null> {
  const candidates = await readWaitingFacts(board);
  if (candidates.length === 0) return null;

  const loaded = await (opts.preset ?? (() => readStatusPreset(opts.presetFile)))();
  if (!loaded.ok) return { computed: false, why: loaded.why };
  return { computed: true, cards: findWaiting(loaded.preset, candidates) };
}
