import { createHash } from "node:crypto";

/**
 * The conversation context id a single-capsule run goes under: one per board,
 * card and address (ADR 0017 a, T3). `"ctx_"` and the first 32 hex digits of
 * `sha256("nexus-transit-context/2\n" + boardId + "\n" + cardId + "\n" + address)`.
 * `cardId` is the board's `crd_…` id, not the card number, which is a per-board
 * display handle.
 *
 * Hashed because an address may hold a `.` (`Stage.track`), which
 * `mur run --context` refuses. Renaming a stage changes its id.
 *
 * The record carries memory only across one card's runs at that address — a
 * retry, a revisit after a route back — and never from card to card, and only
 * when the stage's capsule declares `lifecycle.conversation: threaded`;
 * otherwise each A2A task starts from its briefing alone. Under
 * `inference.transport: process` a context holds one harness session, keyed by
 * the directory it ran in, and every card runs in its own workspace, so a
 * context shared across cards would continue another card's session.
 */
export function transitContextId(boardId: string, cardId: string, address: string): string {
  const digest = createHash("sha256")
    .update(`nexus-transit-context/2\n${boardId}\n${cardId}\n${address}`)
    .digest("hex");
  return `ctx_${digest.slice(0, 32)}`;
}
