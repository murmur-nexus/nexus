import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { pidAlive, processStartToken } from "murmur-sdk-ts";

import type { BoardService } from "../board/index.js";

// A card held by a chat: `nexus transit resume` holds
// `<board dir>/chat-holds/<cardId>.json` for as long as the chat on the card's
// session is open, and the tick claims no card with a live hold. The hold is a
// file beside the board's databases, not a lease, event or status: talking to a
// card's session never writes to the board. Like the driver lock it names its
// holder by pid and process start token, so a hold left by a process that died is
// stale and taken over, and a recycled pid is not mistaken for its holder.

export const CHAT_HOLDS_DIR = "chat-holds";

export interface ChatHolder {
  pid: number;
  startToken: string | null;
  cardId: string;
  /** Epoch ms. */
  startedAt: number;
}

interface ChatHold {
  readonly path: string;
  readonly holder: ChatHolder;
  /** Removes the hold if it still holds this process's bytes. Idempotent. */
  release(): void;
}

export type ChatHoldResult = { kind: "held"; hold: ChatHold } | { kind: "busy"; holder: ChatHolder };

type IsAlive = (holder: ChatHolder) => boolean;

function defaultIsAlive(holder: ChatHolder): boolean {
  return pidAlive(holder.pid) && (processStartToken(holder.pid) ?? null) === holder.startToken;
}

function readHolder(holdPath: string, cardId: string): { bytes: Buffer; holder: ChatHolder | null } | null {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(holdPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const value = JSON.parse(bytes.toString("utf8")) as Partial<ChatHolder>;
    if (typeof value.pid === "number" && Number.isSafeInteger(value.pid)) {
      return {
        bytes,
        holder: {
          pid: value.pid,
          startToken: typeof value.startToken === "string" ? value.startToken : null,
          cardId: typeof value.cardId === "string" ? value.cardId : cardId,
          startedAt: typeof value.startedAt === "number" ? value.startedAt : 0,
        },
      };
    }
  } catch {
    // Unparseable: stale.
  }
  return { bytes, holder: null };
}

/** Holds `cardId` for this process's chat, or says which live process already does. */
export function holdCardForChat(
  board: Pick<BoardService, "paths">,
  cardId: string,
  opts: { clock?: () => number; isAlive?: IsAlive } = {},
): ChatHoldResult {
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const dir = path.join(board.paths.dir, CHAT_HOLDS_DIR);
  const holdPath = path.join(dir, `${cardId}.json`);
  const holder: ChatHolder = {
    pid: process.pid,
    startToken: processStartToken(process.pid) ?? null,
    cardId,
    startedAt: (opts.clock ?? Date.now)(),
  };
  const bytes = Buffer.from(`${JSON.stringify(holder)}\n`);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${cardId}.${process.pid}.${randomBytes(6).toString("hex")}`);
  fs.writeFileSync(temp, bytes, { mode: 0o644 });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.linkSync(temp, holdPath);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const seen = readHolder(holdPath, cardId);
      if (seen === null) {
        if (attempt === 0) continue;
      } else if (seen.holder !== null && isAlive(seen.holder)) {
        return { kind: "busy", holder: seen.holder };
      } else if (attempt === 0) {
        // Stale: remove it only if nobody replaced it since it was read.
        const again = readHolder(holdPath, cardId);
        if (again !== null && again.bytes.equals(seen.bytes)) fs.rmSync(holdPath, { force: true });
        continue;
      }
      const now = readHolder(holdPath, cardId);
      if (now?.holder) return { kind: "busy", holder: now.holder };
      throw new Error(`could not hold card ${cardId} for a chat at ${holdPath}; another nexus is taking it`);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }

  let released = false;
  return {
    kind: "held",
    hold: {
      path: holdPath,
      holder,
      release() {
        if (released) return;
        released = true;
        const seen = readHolder(holdPath, cardId);
        if (seen !== null && seen.bytes.equals(bytes)) fs.rmSync(holdPath, { force: true });
      },
    },
  };
}

/** The live chat holds on the board, by card id. Stale and unreadable files are passed over. */
export function chatHolds(board: Pick<BoardService, "paths">, opts: { isAlive?: IsAlive } = {}): Map<string, ChatHolder> {
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const dir = path.join(board.paths.dir, CHAT_HOLDS_DIR);
  const holds = new Map<string, ChatHolder>();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return holds;
    throw err;
  }
  for (const name of names) {
    if (name.startsWith(".") || !name.endsWith(".json")) continue;
    const cardId = name.slice(0, -".json".length);
    let seen: ReturnType<typeof readHolder>;
    try {
      seen = readHolder(path.join(dir, name), cardId);
    } catch {
      continue;
    }
    if (seen?.holder && isAlive(seen.holder)) holds.set(cardId, { ...seen.holder, cardId });
  }
  return holds;
}

/** What `nexus transit resume` says when another nexus holds the card. */
export function chatBusyLine(number: number, holder: ChatHolder): string {
  return `card ${number} is already in a chat in another nexus (pid ${holder.pid}); leave that chat first`;
}
