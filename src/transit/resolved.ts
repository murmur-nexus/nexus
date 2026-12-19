import type { BoardEvent, BoardService, Card } from "./board/index.js";
import { shellQuote } from "./host/shell.js";
import { addressOf, applyUnblock, effectiveUnblock, type Preset, type TaggedCommand } from "./preset/index.js";
import type { StatusPreset } from "./waiting.js";

// A card left `stalled` after its needs_human item was resolved: no tick runs a
// stalled card and no item asks anyone about it, so the needs list
// (./needs.ts), `status --json`, `show` and the done lines of `resolve` name it and the commands that move it on. Everything here but `readResolved` is pure, and nothing writes. Kept
// off `./intervene/plan.js`, which pulls workspace
// providers onto `status`'s path.

export interface ResolvedCard {
  card: Card;
  /** The latest `needs-human-resolved` event's time, else the card's `updatedAt`. */
  since: number;
}

export interface ResolvedSection {
  cards: ResolvedCard[];
  /** Null when the preset could not be read; the moves are then the preset-free ones. */
  preset: Preset | null;
}

/**
 * Whether the card is stalled with nothing asking a person about it: not
 * archived, not running, and no open needs_human item (`open` holds those
 * cards' ids). A stalled card always had an item, so its item was resolved.
 */
export function isResolvedStalled(card: Pick<Card, "cardId" | "status" | "archivedAt" | "running">, open: ReadonlySet<string>): boolean {
  return card.status === "stalled" && card.archivedAt === null && !card.running && !open.has(card.cardId);
}

/** The `at` of the card's latest `needs-human-resolved` event, else `card.updatedAt`. */
export function resolvedSince(card: Pick<Card, "updatedAt">, events: readonly Pick<BoardEvent, "kind" | "at">[]): number {
  let at: number | null = null;
  for (const e of events) if (e.kind === "needs-human-resolved" && (at === null || e.at >= at)) at = e.at;
  return at ?? card.updatedAt;
}

/**
 * The address that follows `stage`: the next
 * stage in preset order, on a branch stage's `default_track`. Null at the last
 * stage, at a stage the preset lacks, and before a branch stage with no
 * `default_track`.
 */
export function nextAddress(preset: Preset, stage: string): string | null {
  const from = preset.stages.find((s) => s.name === stage);
  if (from === undefined) return null;
  const to = preset.stages[from.index + 1];
  if (to === undefined) return null;
  if (to.work.kind === "tracks" && to.work.mode === "branch") {
    return to.work.defaultTrack === null ? null : addressOf(to.name, to.work.defaultTrack);
  }
  return to.name;
}

/**
 * The commands that move a resolved stalled card on: the stage's `unblock`
 * commands from `unblockFrom`, filled in for the card, then the built-ins it
 * does not hide (`applyUnblock`), in order: retry (left out when the preset
 * lacks the stage or it runs nothing), mv to the next stage (`<stage>` when
 * that cannot be named), and park. `unblockFrom` defaults to `preset`;
 * `resolve`, which loads no preset to plan with, passes the board's preset
 * there alone, so a stage with no block prints what it printed before.
 */
export function resolvedMoves(card: Pick<Card, "number" | "cardId" | "stage">, preset: Preset | null, unblockFrom: Preset | null = preset): string[] {
  const n = card.number;
  const moves: TaggedCommand[] = [];
  const stage = preset?.stages.find((s) => s.name === card.stage);
  if (preset === null || (stage !== undefined && stage.work.kind !== "none")) moves.push({ suggestion: "retry", command: `nexus transit retry ${n}` });
  const next = preset === null ? null : nextAddress(preset, card.stage);
  moves.push({ suggestion: "mv", command: `nexus transit ${next === null ? `mv ${n} <stage>` : shellQuote(["mv", String(n), next])}` });
  moves.push({ suggestion: "park", command: `nexus transit park ${n}` });
  return applyUnblock(moves, effectiveUnblock(unblockFrom?.stages.find((s) => s.name === card.stage), "wait"), card);
}

function joinOr(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

/** `nothing runs it until a person moves it on: a, b, c or d`. */
export function resolvedHint(card: Pick<Card, "number" | "cardId" | "stage">, preset: Preset | null, unblockFrom: Preset | null = preset): string {
  return `nothing runs it until a person moves it on: ${joinOr(resolvedMoves(card, preset, unblockFrom))}`;
}

/**
 * The board's resolved stalled cards, and, only when there is one, the preset
 * from `opts.preset` (null when it could not be read). Writes nothing.
 */
export async function readResolved(board: BoardService, opts: { preset: () => Promise<StatusPreset> }): Promise<ResolvedSection> {
  const open = new Set((await board.needsHuman()).map((item) => item.cardId));
  const cards: ResolvedCard[] = [];
  for (const card of await board.listCards()) {
    if (!isResolvedStalled(card, open)) continue;
    cards.push({ card, since: resolvedSince(card, await board.listEvents({ cardId: card.cardId })) });
  }
  if (cards.length === 0) return { cards, preset: null };
  const loaded = await opts.preset();
  return { cards, preset: loaded.ok ? loaded.preset : null };
}
