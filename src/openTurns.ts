import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { type DisplayItem, type Message, finalizeItems, withoutPending } from "./state.js";
import { MAX_BYTES, historyDir, isDisplayItem, withValidAttachments } from "./historyFiles.js";
import { isRecord } from "./util.js";

/**
 * The turns a window had sent and not yet seen settle, saved as it goes so a later
 * window on the same conversation can carry on with them.
 *
 * Only a conversation murmur keeps no record for (`inference.transport: process`)
 * needs this: there the presentation history is the whole scrollback, and it holds a
 * turn only once that turn settles. A turn left open when the window closed would
 * otherwise vanish, along with everything the capsule did after it.
 */

const VERSION = 1;
const FILE_NAME = "open-turns.json";

export interface OpenTurn {
  taskId: string;
  /** `capsule.sessionId` of the capsule that runs it. */
  sessionId: string;
  /** Exactly what was sent. */
  userText: string;
  state: "running" | "queued";
  /** What the window showed for it: never a "pending" item; text and thinking may be incomplete. */
  items: DisplayItem[];
  /** Epoch ms the task started, once it has. */
  startedAt?: number;
  /** Epoch ms of the write that saved it. */
  savedAt: number;
  /** Set when the size cap forced `items: []`: the turn is kept, its steps are not. */
  itemsDropped?: true;
}

interface StoredOpenTurns {
  version: typeof VERSION;
  contextId: string;
  turns: OpenTurn[];
}

function openTurnsPath(workdir: string, contextId: string): string {
  const { dir, safeId } = historyDir(workdir, contextId);
  return path.join(dir, `${safeId}-${FILE_NAME}`);
}

/**
 * Replaces the file with `turns`, in execution order (the running turn first, then the
 * queued ones in send order); an empty list removes it. Over the size cap every turn is
 * written with no items rather than any turn being lost. Never throws, and never
 * creates a work folder that is gone.
 */
export function saveOpenTurns(workdir: string, contextId: string, turns: readonly OpenTurn[]): void {
  let temp: string | undefined;
  try {
    const file = openTurnsPath(workdir, contextId);
    if (turns.length === 0) {
      try { fs.unlinkSync(file); } catch { /* absent already */ }
      return;
    }
    // A project folder removed while the window was open is not brought back by a save.
    if (!fs.existsSync(workdir)) return;
    const stored: StoredOpenTurns = {
      version: VERSION,
      contextId,
      turns: turns.map((turn) => ({ ...turn, items: withoutPending(turn.items) })),
    };
    let body = JSON.stringify(stored);
    if (Buffer.byteLength(body, "utf8") > MAX_BYTES) {
      stored.turns = stored.turns.map((turn) => ({ ...turn, items: [], itemsDropped: true }));
      body = JSON.stringify(stored);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, body, { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch {
    if (temp) {
      try { fs.unlinkSync(temp); } catch { /* best-effort cleanup */ }
    }
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function decodeTurn(value: unknown): OpenTurn | null {
  if (!isRecord(value)) return null;
  if (typeof value.taskId !== "string" || value.taskId === ""
    || typeof value.sessionId !== "string"
    || typeof value.userText !== "string"
    || (value.state !== "running" && value.state !== "queued")
    || !Array.isArray(value.items) || !value.items.every(isDisplayItem)
    || (value.startedAt !== undefined && !isFiniteNumber(value.startedAt))
    || !isFiniteNumber(value.savedAt)
    || (value.itemsDropped !== undefined && value.itemsDropped !== true)) return null;
  return {
    taskId: value.taskId,
    sessionId: value.sessionId,
    userText: value.userText,
    state: value.state,
    items: withValidAttachments(value.items),
    ...(value.startedAt !== undefined ? { startedAt: value.startedAt } : {}),
    savedAt: value.savedAt,
    ...(value.itemsDropped ? { itemsDropped: true as const } : {}),
  };
}

/**
 * The open turns saved for this conversation, in execution order, or `[]` when there
 * is no readable file. A turn that fails its checks is skipped, not the file; a turn
 * `settled` already answers was saved to the history before the open file caught up,
 * and is dropped.
 */
export function loadOpenTurns(workdir: string, contextId: string, settled: readonly Message[]): OpenTurn[] {
  try {
    const file = openTurnsPath(workdir, contextId);
    if (fs.statSync(file).size > MAX_BYTES) return [];
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isRecord(parsed) || parsed.version !== VERSION || parsed.contextId !== contextId) return [];
    if (!Array.isArray(parsed.turns)) return [];
    const settledIds = new Set(settled.flatMap((m) => (m.role === "agent" ? [m.taskId] : [])));
    const turns: OpenTurn[] = [];
    for (const raw of parsed.turns) {
      const turn = decodeTurn(raw);
      if (turn && !settledIds.has(turn.taskId)) turns.push(turn);
    }
    return turns;
  } catch {
    return [];
  }
}

/**
 * Whether a replayed item is the saved one. Text still streaming on either side
 * matches the other when it is the start of it: the saved one stopped where the
 * window closed, and the replay rebuilds a text one chunk at a time.
 */
function sameItem(saved: DisplayItem, replayed: DisplayItem): boolean {
  if (saved.kind === "tool" && replayed.kind === "tool") {
    return saved.source === replayed.source && saved.summary === replayed.summary;
  }
  // A replayed call whose artifact has not arrived yet: its row is where the saved
  // call's result will go, so it is that call when the ids agree (or, without an id,
  // the tool names do).
  if (saved.kind === "tool" && replayed.kind === "pending") {
    const savedId = saved.outcome?.toolCallId;
    return savedId ? savedId === replayed.toolCallId : saved.source === replayed.toolName;
  }
  if ((saved.kind === "text" && replayed.kind === "text") || (saved.kind === "thinking" && replayed.kind === "thinking")) {
    return saved.content === replayed.content
      || (!saved.complete && replayed.content.startsWith(saved.content))
      || (!replayed.complete && saved.content.startsWith(replayed.content));
  }
  return false;
}

/**
 * What an adopted turn shows: the items a window saved for it joined to the items the
 * door's replay has rebuilt since.
 *
 * The replay is placed at the earliest point of what was saved that it agrees with:
 * at the start when the door still holds the whole turn, further in when it has
 * dropped the turn's first events. The overlap is shown once. While the replay is
 * still short of the end of what was saved, what was saved is shown. A replay that
 * agrees with no part of what was saved is shown after it, and `gap` says steps
 * between the two may be missing.
 */
export function mergeAdoptedItems(
  saved: readonly DisplayItem[],
  replayed: readonly DisplayItem[],
): { items: DisplayItem[]; gap: boolean } {
  if (replayed.length === 0) return { items: [...saved], gap: false };
  for (let offset = 0; offset < saved.length; offset++) {
    const overlap = Math.min(saved.length - offset, replayed.length);
    let agrees = true;
    for (let j = 0; j < overlap; j++) {
      if (!sameItem(saved[offset + j], replayed[j])) { agrees = false; break; }
    }
    if (!agrees) continue;
    if (replayed.length < saved.length - offset) return { items: [...saved], gap: false };
    // Where the replay has not yet caught up with an item the window saw whole (a text
    // still streaming, a call whose result has not arrived), the saved one is shown.
    const joined = replayed.map((item, j) => {
      const known = j < overlap ? saved[offset + j] : undefined;
      if (!known) return item;
      if (item.kind === "pending") return known;
      return (item.kind === "text" || item.kind === "thinking") && !item.complete
        && known.kind === item.kind && known.content.length > item.content.length
        ? known
        : item;
    });
    return { items: [...saved.slice(0, offset), ...joined], gap: false };
  }
  return { items: [...saved, ...replayed], gap: saved.length > 0 };
}

/**
 * The prompt and the interrupted answer for an open turn nexus can no longer follow:
 * what was saved for it, and where the capsule's own record of it is.
 *
 * `finalState: "failed"` is deliberate: an older nexus reading the history file still
 * accepts the turn, and shows it as failed, instead of rejecting the whole file.
 */
export function interruptedTurnMessages(turn: OpenTurn, workdir: string): [Message, Message] {
  const dropped = turn.itemsDropped ? " (its steps were too large to keep)" : "";
  const reason =
    "this turn had not finished when the window that sent it closed, and the capsule that ran it has "
    + `ended since, so nexus has only what it saw${dropped}. `
    + `The capsule's own record: mur trace show ${turn.sessionId} --workdir=${workdir}`;
  return [
    { id: `history-open-u-${turn.taskId}`, role: "user", text: turn.userText },
    {
      id: `a-${turn.taskId}`,
      role: "agent",
      taskId: turn.taskId,
      finalState: "failed",
      interrupted: true,
      items: finalizeItems(turn.items),
      reason,
    },
  ];
}
