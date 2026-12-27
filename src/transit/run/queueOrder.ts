import type { Card } from "../board/types.js";

/**
 * How many cards deep the longest line of unfinished cards waiting on each card
 * is: 0 for a card nothing waits on, 1 for one with dependents none of which has
 * a dependent of its own, and so on. A card on a dependency cycle counts the
 * cycle once.
 */
export function chainBelow(cards: readonly Card[], finished: (card: Card) => boolean): Map<string, number> {
  const dependents = new Map<string, Card[]>();
  for (const card of cards) {
    if (finished(card)) continue;
    for (const on of card.dependsOn) {
      const list = dependents.get(on);
      if (list === undefined) dependents.set(on, [card]);
      else list.push(card);
    }
  }
  const found = new Map<string, number>();
  const walking = new Set<string>();
  const depth = (cardId: string): number => {
    const known = found.get(cardId);
    if (known !== undefined) return known;
    if (walking.has(cardId)) return 0;
    walking.add(cardId);
    let most = 0;
    for (const next of dependents.get(cardId) ?? []) most = Math.max(most, 1 + depth(next.cardId));
    walking.delete(cardId);
    found.set(cardId, most);
    return most;
  };
  for (const card of cards) depth(card.cardId);
  return found;
}
