import fs from "node:fs";
import path from "node:path";
import type { Message } from "./state.js";
import {
  MAX_BYTES,
  historyDir,
  isDisplayItem,
  readHistoryFile,
  withHistoryLock,
  withValidAttachments as validItems,
  writeHistoryFile,
} from "./historyFiles.js";
import { isRecord } from "./util.js";
import { loadOpenTurns } from "./openTurns.js";

export { historyDir } from "./historyFiles.js";

const VERSION = 2;
const FILE_NAME = "presentation-history.json";

type AgentMessage = Extract<Message, { role: "agent" }>;

interface StoredTurn {
  /** Ordinal of the turn among the saved ones; written for the format, not matched on. */
  index: number;
  userText: string;
  assistantText: string;
  message: AgentMessage;
}

function historyPath(workdir: string, contextId: string): string {
  const { dir, safeId } = historyDir(workdir, contextId);
  return path.join(dir, `${safeId}-${FILE_NAME}`);
}

function withValidAttachments(message: AgentMessage): AgentMessage {
  return { ...message, items: validItems(message.items) };
}

function isAgentMessage(value: unknown): value is AgentMessage {
  if (!isRecord(value) || value.role !== "agent") return false;
  return typeof value.id === "string"
    && typeof value.taskId === "string"
    && (value.finalState === "completed" || value.finalState === "failed" || value.finalState === "cancelled")
    && (value.reason === undefined || typeof value.reason === "string")
    && (value.response === undefined || typeof value.response === "string")
    && (value.durationMs === undefined || (typeof value.durationMs === "number" && Number.isFinite(value.durationMs) && value.durationMs >= 0))
    && (value.interrupted === undefined || value.interrupted === true)
    && Array.isArray(value.items)
    && value.items.every(isDisplayItem);
}

function assistantText(message: AgentMessage): string {
  if (message.response !== undefined) return message.response;
  const answer = [...message.items].reverse().find((item) => item.kind === "text");
  return answer?.content ?? "";
}

function decodeTurns(value: unknown, contextId: string): StoredTurn[] | null {
  if (!isRecord(value) || !Array.isArray(value.turns) || value.contextId !== contextId) return null;
  const turns: StoredTurn[] = [];
  for (const turn of value.turns) {
    if (!isRecord(turn)
      || typeof turn.index !== "number"
      || !Number.isInteger(turn.index)
      || turn.index < 0
      || typeof turn.userText !== "string"
      || typeof turn.assistantText !== "string"
      || !isAgentMessage(turn.message)) return null;
    // A turn rebuilt from the record has nothing to add to the record. Files
    // written before `replayed` existed hold such turns under their replay id.
    if (turn.message.replayed || turn.message.id.startsWith("resume-a-")) continue;
    turns.push({
      index: turn.index,
      userText: turn.userText,
      assistantText: turn.assistantText,
      message: withValidAttachments(turn.message),
    });
  }
  return turns;
}

function decodeHistory(parsed: unknown, contextId: string): StoredTurn[] | null {
  return isRecord(parsed) && parsed.version === VERSION ? decodeTurns(parsed, contextId) : null;
}

function loadTurns(workdir: string, contextId: string): StoredTurn[] | null {
  try {
    return decodeHistory(readHistoryFile(historyPath(workdir, contextId)), contextId);
  } catch {
    return null;
  }
}

function sameText(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

/**
 * Enriches the authoritative conversation without ever removing, inserting, or
 * reordering one of its messages. Each replayed turn takes the first saved turn
 * after the last one used whose prompt and answer both match it; a saved turn
 * the record does not hold (a slash command, a turn sent elsewhere) is passed
 * over rather than ending enrichment for the rest of the conversation.
 */
export function enrichPresentationHistory(
  workdir: string,
  contextId: string,
  authoritative: readonly Message[],
): Message[] {
  const turns = loadTurns(workdir, contextId);
  if (!turns || turns.length === 0) return [...authoritative];

  let cursor = 0;
  let userText = "";
  return authoritative.map((message) => {
    if (message.role === "user") {
      userText = message.text;
      return message;
    }
    if (!message.replayed) return message;
    const recordedText = assistantText(message);
    for (let i = cursor; i < turns.length; i++) {
      const turn = turns[i];
      if (sameText(turn.userText, userText) && sameText(turn.assistantText, recordedText)) {
        cursor = i + 1;
        return turn.message;
      }
    }
    return message;
  });
}

/**
 * Adds this window's rich agent turns to the context's history file, beside the turns
 * other windows saved there; authoritative user messages are never persisted. A turn is
 * one capsule task, so a task two windows followed is kept once. A turn's prompt is the
 * user message naming its task; where none does, the last message naming no task above it.
 *
 * `held` is the task ids this window knows the file has held, and grows with each save.
 * One of them missing from the file was dropped by the cap, and is not added again.
 *
 * Returns true when a turn was left out to stay under the cap, so the caller can say so
 * once. A save that could not be made is not a trim and returns false.
 */
export function savePresentationHistory(
  workdir: string,
  contextId: string,
  messages: readonly Message[],
  held?: Set<string>,
): boolean {
  try {
    const own: Array<Omit<StoredTurn, "index">> = [];
    let untagged = "";
    const prompts = new Map<string, string>();
    for (const message of messages) {
      if (message.role === "user") {
        // A refused message never reached the capsule, so no turn answers it, and an
        // answer to a question is not what the turn was asked.
        if (message.refused || message.answer) continue;
        if (message.taskId === undefined) untagged = message.text;
        else prompts.set(message.taskId, message.text);
      } else if (!message.replayed && !message.observed) {
        const userText = prompts.get(message.taskId) ?? untagged;
        own.push({ userText, assistantText: assistantText(message), message });
      }
    }
    if (own.every((turn) => held?.has(turn.message.taskId))) return false;
    const file = historyPath(workdir, contextId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const trimmed = withHistoryLock(workdir, () => mergeTurns(file, contextId, own, held));
    for (const turn of own) held?.add(turn.message.taskId);
    return trimmed;
  } catch {
    // Presentation enrichment is optional and must never block a session.
    return false;
  }
}

/** The read, merge and write of `savePresentationHistory`, run under the history lock. */
function mergeTurns(
  file: string,
  contextId: string,
  own: ReadonlyArray<Omit<StoredTurn, "index">>,
  held: ReadonlySet<string> | undefined,
): boolean {
  const saved = decodeHistory(readHistoryFile(file), contextId);
  const turns = saved ?? [];
  const at = new Map(turns.map((turn, i) => [turn.message.taskId, i]));
  let index = turns.reduce((max, turn) => Math.max(max, turn.index), -1) + 1;
  let changed = false;
  for (const turn of own) {
    const { taskId } = turn.message;
    const known = at.get(taskId);
    if (known !== undefined) {
      // Only a turn another window saw cut short gains from being saved again.
      if (!turns[known].message.interrupted || turn.message.interrupted) continue;
      turns[known] = { index: turns[known].index, ...turn };
    } else {
      // With no file there is nothing the cap dropped, so everything is written again.
      if (saved && held?.has(taskId)) continue;
      at.set(taskId, turns.length);
      turns.push({ index: index++, ...turn });
    }
    changed = true;
  }
  if (!changed) return false;

  const head = `{"version":${VERSION},"contextId":${JSON.stringify(contextId)},"turns":[`;
  const tail = "]}";
  const room = MAX_BYTES - Buffer.byteLength(head + tail, "utf8");
  const parts = turns.map((turn) => JSON.stringify(turn));
  // The newest turns that fit, with no gap: a turn too large for any file is passed over.
  const kept: string[] = [];
  let total = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const size = Buffer.byteLength(parts[i], "utf8");
    if (size > room) continue;
    const next = total + size + (kept.length > 0 ? 1 : 0);
    if (next > room) break;
    total = next;
    kept.push(parts[i]);
  }
  if (kept.length > 0) writeHistoryFile(file, head + kept.reverse().join(",") + tail);
  return kept.length < parts.length;
}

/**
 * The scrollback of a conversation murmur keeps no message record for.
 *
 * On `inference.transport: process` the harness owns the conversation: murmur
 * writes no `conversation.jsonl` and remembers only the session id the harness
 * answers to, so these saved turns are the only account of what was said. A
 * conversation-backed resume enriches its record with the same turns instead —
 * see enrichPresentationHistory, which is the authoritative path where there is
 * a record to be authoritative.
 *
 * Null when this context saved nothing, which is a conversation with no
 * scrollback to replay rather than an error.
 */
export function presentationHistoryMessages(workdir: string, contextId: string): Message[] | null {
  const turns = loadTurns(workdir, contextId);
  if (turns === null || turns.length === 0) return null;
  const messages: Message[] = [];
  for (const turn of turns) {
    messages.push({ id: `history-u-${turn.index}`, role: "user", text: turn.userText });
    messages.push(turn.message);
  }
  return messages;
}

/**
 * What a picker row shows for such a conversation, or null when it saved nothing.
 *
 * A turn still open when the last window closed counts as well: it is a prompt and
 * an answer the next window shows, settled or interrupted.
 */
export function presentationHistorySummary(
  workdir: string,
  contextId: string,
): { firstPrompt: string | undefined; messageCount: number } | null {
  const messages = presentationHistoryMessages(workdir, contextId) ?? [];
  const open = loadOpenTurns(workdir, contextId, messages);
  if (messages.length === 0 && open.length === 0) return null;
  const first = messages.find((m) => m.role === "user");
  const prompt = first && first.role === "user" ? first.text : (open[0]?.userText ?? "");
  const firstPrompt = prompt.trim();
  return {
    firstPrompt: firstPrompt === "" ? undefined : firstPrompt,
    messageCount: messages.length + 2 * open.length,
  };
}
