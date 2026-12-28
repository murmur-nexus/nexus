import { DEPENDENCY_MERGED_EVENT, DEPENDENCY_RELEASED_EVENT, heldCommits, shippingGate, type HeldCommit } from "./dependencyMerge.js";
import { checkRule, formatWait, holdingOf, type AdmissionFacts, type AdmissionRule, type CardHolding } from "./admission/index.js";
import type { BoardService, Card, Lease } from "./board/index.js";
import { resolveAddress, type Preset } from "./preset/index.js";

// Whether a person's forward `mv` would be accepted, as the needs list asks it
// before offering the move. It runs the admission rules a forward move meets
// at `enter` that read only the board: the workspace budget needs a workspace
// provider, and a required deliverable's file being gone needs one to locate
// it, so `mv` still checks those two itself. Everything but `readForwardFacts`
// is pure.

/** What `forwardRefusal` reads, gathered once by `readForwardFacts`. */
export interface ForwardFacts {
  /** Every card on the board, archived ones included. */
  cards: readonly Card[];
  live: readonly Lease[];
  /** By card id, as the board records them (no file check); empty when no stage has `requires`, `requires_fields` or `skip_if`. */
  holdings: ReadonlyMap<string, CardHolding>;
  held?: AdmissionFacts["held"];
}

/** The rules checked, in ADMISSION_RULES order: those a forward move runs at `enter` that need no workspace provider. */
export const FORWARD_RULES: readonly AdmissionRule[] = ["requires", "requires-fields", "dependencies", "epic-slots", "touch-lock"];

/**
 * Cards (archived too), live leases, and — only when some stage has
 * `requires`, `requires_fields` or `skip_if` — `holdingOf(deliverables, fields)`
 * for every unarchived card. Reads only.
 */
export async function readForwardFacts(board: BoardService, preset: Preset): Promise<ForwardFacts> {
  const cards = await board.listCards({ includeArchived: true });
  const live = await board.liveLeases();
  const holdings = new Map<string, CardHolding>();
  if (preset.stages.some((s) => s.requires.length > 0 || s.requiresFields.length > 0 || s.skipIf !== null)) {
    for (const c of cards) {
      if (c.archivedAt !== null) continue;
      holdings.set(c.cardId, holdingOf(await board.listDeliverables(c.cardId), await board.getFields(c.cardId)));
    }
  }
  return { cards, live, holdings, held: await readHeld(board, preset, cards) };
}

/** Each unarchived card's held commits; empty without a `merge_dependencies` stage. */
export async function readHeld(board: BoardService, preset: Preset, cards: readonly Card[]): Promise<Map<string, HeldCommit[]>> {
  const found = new Map<string, HeldCommit[]>();
  if (shippingGate(preset) === null) return found;
  for (const c of cards) {
    if (c.archivedAt !== null) continue;
    const held = heldCommits(await board.listEvents({ cardId: c.cardId, kinds: [DEPENDENCY_MERGED_EVENT, DEPENDENCY_RELEASED_EVENT] }));
    if (held.length > 0) found.set(c.cardId, held);
  }
  return found;
}

/**
 * The line `mv` refuses with — `card <n> cannot enter <Stage>: <formatWait(wait)>` —
 * for the first FORWARD_RULES rule that holds `card` from `address` as a
 * person's move at `enter`; null when none does, when the address does not
 * resolve, or when it is not a stage ahead of the card's. Pure.
 */
export function forwardRefusal(preset: Preset, card: Card, address: string, facts: ForwardFacts): string | null {
  const resolved = resolveAddress(preset, address);
  if (!resolved.ok) return null;
  const destination = preset.stages[resolved.to.stageIndex];
  const from = preset.stages.find((s) => s.name === card.stage);
  if (destination === undefined || from === undefined || destination.index <= from.index) return null;
  const admission: AdmissionFacts = {
    preset,
    cards: facts.cards,
    live: facts.live,
    machine: null,
    workspaces: new Map(),
    holdings: facts.holdings,
    held: facts.held,
    host: null,
  };
  for (const rule of FORWARD_RULES) {
    const wait = checkRule(rule, { card, destination, point: "enter", capsules: 0, manual: true }, admission);
    if (wait !== null) return `card ${card.number} cannot enter ${destination.name}: ${formatWait(wait)}`;
  }
  return null;
}
