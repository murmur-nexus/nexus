import fs from "node:fs";
import path from "node:path";

import type { BoardPaths, BoardService } from "../board/index.js";
import { writeAtomically } from "../cards/atomicWrite.js";

// The board cap: a ceiling on how many cards a board starts and how many tokens its
// runs spend, kept in `.nexus/transit/board/cap.json` beside the rest of the board's
// host-local state. The tick engine reads it at the start of every dispatch pass and
// holds, after admission and before the claim, a card that never started once the
// cap is reached: one `card-capped` needs-a-person item, which keeps the card out of
// the candidates as every open item does. A person's `resolve` of that item
// lets the card start, and the cap never holds it again. A card that has started
// is never held. No cap.json, no gate.

/** The cap file's name in the board directory. */
export const CAP_FILE = "cap.json";

/** The event a held card gets. */
export const CAPPED_EVENT = "card-capped";

export interface BoardCap {
  /** Cards that may start: every card with a `card-claimed` event, archived ones included. Null for no limit. */
  maxCards: number | null;
  /** Board tokens (input + output, summed as `nexus transit cost` sums them) after which no new card starts. Null for no limit. */
  maxTokens: number | null;
}

export type CapLimit = "cards" | "tokens";

/** Why the gate held a card. */
export interface CapHold {
  limit: CapLimit;
  max: number;
  used: number;
  /** The needs-a-person reason, as `capReason` words it. */
  reason: string;
}

export class CapFileError extends Error {}

function limitOf(raw: unknown, key: string, file: string): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    throw new CapFileError(`${file}: ${key} must be a positive integer or null, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

/** The board's cap, or null when it has no cap.json. A file that is not `{ maxCards, maxTokens }` throws CapFileError. */
export function readBoardCap(paths: Pick<BoardPaths, "capFile">): BoardCap | null {
  let text: string;
  try {
    text = fs.readFileSync(paths.capFile, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CapFileError(`${paths.capFile} could not be read: ${(err as Error).message}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new CapFileError(`${paths.capFile} is not JSON: ${(err as Error).message}`);
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new CapFileError(`${paths.capFile} is not a JSON object`);
  const d = doc as Record<string, unknown>;
  for (const key of Object.keys(d)) {
    if (key !== "maxCards" && key !== "maxTokens") throw new CapFileError(`${paths.capFile}: unknown key ${JSON.stringify(key)}`);
  }
  return { maxCards: limitOf(d.maxCards, "maxCards", paths.capFile), maxTokens: limitOf(d.maxTokens, "maxTokens", paths.capFile) };
}

/** Writes `cap` to cap.json, a temporary file renamed into place. */
export function writeBoardCap(paths: Pick<BoardPaths, "capFile">, cap: BoardCap): void {
  const dir = path.dirname(paths.capFile);
  fs.mkdirSync(dir, { recursive: true });
  writeAtomically(dir, path.basename(paths.capFile), `${JSON.stringify({ maxCards: cap.maxCards, maxTokens: cap.maxTokens })}\n`);
}

/** `<n> cards` or `<n> tokens`. */
export function capAmount(n: number, limit: CapLimit): string {
  return `${n} ${limit === "cards" ? (n === 1 ? "card" : "cards") : n === 1 ? "token" : "tokens"}`;
}

/** The text a held card's tick entry carries: `the board's cap of <max> <cards|tokens> is reached (<used> used)`. */
export function capReached(limit: CapLimit, max: number, used: number): string {
  return `the board's cap of ${capAmount(max, limit)} is reached (${used} used)`;
}

/** The needs-a-person reason of a `card-capped` event. */
export function capReason(limit: CapLimit, max: number, used: number): string {
  return `${capReached(limit, max, used)}; resolve lets this card start, or raise the cap`;
}

export interface CapGate {
  readonly cap: BoardCap;
  /** Whether the cap holds `cardId`, a candidate admission admitted; null to let it be claimed. */
  check(cardId: string): Promise<CapHold | null>;
  /** A card claimed in this pass: it counts as started, and is never held. */
  claimed(cardId: string): void;
}

export interface CapGateOptions {
  /** Board tokens, input + output. Read at most once per gate, and only when a card could be held for tokens. Default: the board's runs, summed as `nexus transit cost` sums them. */
  tokensUsed: () => Promise<number>;
}

/**
 * The cap gate for one dispatch pass: null when the board has no cap.json, or one with
 * neither limit. Reads which cards started (`card-claimed`) and which the cap already held
 * (`card-capped`) once, on the first check. A CapFileError propagates.
 */
export function createCapGate(board: Pick<BoardService, "paths" | "listEvents">, opts: CapGateOptions): CapGate | null {
  const cap = readBoardCap(board.paths);
  if (cap === null || (cap.maxCards === null && cap.maxTokens === null)) return null;
  let seen: Promise<{ started: Set<string>; capped: Set<string> }> | null = null;
  const read = () =>
    (seen ??= board.listEvents({ kinds: ["card-claimed", CAPPED_EVENT] }).then((events) => {
      const started = new Set<string>();
      const capped = new Set<string>();
      for (const e of events) {
        if (e.cardId === null) continue;
        (e.kind === CAPPED_EVENT ? capped : started).add(e.cardId);
      }
      return { started, capped };
    }));
  let tokens: Promise<number> | null = null;
  // Claimed earlier in this pass; their `card-claimed` events may be written after the read.
  const claimedHere = new Set<string>();
  return {
    cap,
    async check(cardId) {
      const { started, capped } = await read();
      // Started cards are never held; a card the cap held once was let go by a person.
      if (started.has(cardId) || claimedHere.has(cardId) || capped.has(cardId)) return null;
      const startedCount = started.size + [...claimedHere].filter((c) => !started.has(c)).length;
      if (cap.maxCards !== null && startedCount >= cap.maxCards) {
        return { limit: "cards", max: cap.maxCards, used: startedCount, reason: capReason("cards", cap.maxCards, startedCount) };
      }
      if (cap.maxTokens !== null) {
        const used = await (tokens ??= opts.tokensUsed());
        if (used >= cap.maxTokens) return { limit: "tokens", max: cap.maxTokens, used, reason: capReason("tokens", cap.maxTokens, used) };
      }
      return null;
    },
    claimed(cardId) {
      claimedHere.add(cardId);
    },
  };
}
