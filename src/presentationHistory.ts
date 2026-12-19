import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Message } from "./state.js";
import { MAX_BYTES, historyDir, isDisplayItem, withValidAttachments as validItems } from "./historyFiles.js";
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

interface StoredHistoryV2 {
  version: typeof VERSION;
  contextId: string;
  turns: StoredTurn[];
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

function loadTurns(workdir: string, contextId: string): StoredTurn[] | null {
  try {
    const file = historyPath(workdir, contextId);
    // savePresentationHistory now trims to stay at or under MAX_BYTES on every
    // successful write, so a file still over the cap on disk was not produced
    // by this version's save path; distrusting it is the same rule the save
    // path enforces continuously, not a separate one.
    if (fs.statSync(file).size > MAX_BYTES) return null;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isRecord(parsed)) return null;
    return parsed.version === VERSION ? decodeTurns(parsed, contextId) : null;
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
 * Saves only rich agent turns; the recorded Conversation remains history authority.
 *
 * Returns true when this call had to drop one or more of the oldest turns to
 * fit the saved body under MAX_BYTES (including the case where not even the
 * newest turn fits, so the file is unlinked instead), false otherwise —
 * nothing to save, a normal under-cap write, or any error caught below.
 */
export function savePresentationHistory(workdir: string, contextId: string, messages: readonly Message[]): boolean {
  let temp: string | undefined;
  try {
    const file = historyPath(workdir, contextId);
    const turns: StoredTurn[] = [];
    let userText = "";
    for (const message of messages) {
      if (message.role === "user") {
        // A refused message never reached the capsule, so no turn answers it.
        if (!message.refused) userText = message.text;
      } else if (!message.replayed) {
        turns.push({ index: turns.length, userText, assistantText: assistantText(message), message });
      }
    }
    // Until a turn with rich items settles there is nothing to save, and the
    // cache a resume was enriched from must not be overwritten with nothing.
    if (turns.length === 0) return false;
    let history: StoredHistoryV2 = { version: VERSION, contextId, turns };
    let body = JSON.stringify(history);
    let trimmed = false;

    if (Buffer.byteLength(body, "utf8") > MAX_BYTES) {
      trimmed = true;
      // Keep the newest turns only: sum each turn's own serialised size from
      // the newest backward until the running total would cross MAX_BYTES,
      // rather than re-serialising the whole remaining array on every drop.
      const sizes = turns.map((turn) => Buffer.byteLength(JSON.stringify(turn), "utf8"));
      let kept = 0;
      let total = 0;
      for (let i = turns.length - 1; i >= 0; i--) {
        // +1 accounts for the comma joining this turn to the ones already kept.
        const next = total + sizes[i] + (kept > 0 ? 1 : 0);
        if (next > MAX_BYTES) break;
        total = next;
        kept++;
      }
      const keptTurns = turns.slice(turns.length - kept);
      if (keptTurns.length === 0) {
        // Not even the newest turn fits on its own: nothing safe to keep.
        try { fs.unlinkSync(file); } catch { /* absent or not removable: load is still best-effort */ }
        return true;
      }
      history = { version: VERSION, contextId, turns: keptTurns };
      body = JSON.stringify(history);
      // The running-sum estimate leaves a margin for structural overhead; verify
      // the actual assembled body and drop one more turn if it is still over.
      while (Buffer.byteLength(body, "utf8") > MAX_BYTES && history.turns.length > 1) {
        history = { version: VERSION, contextId, turns: history.turns.slice(1) };
        body = JSON.stringify(history);
      }
      if (Buffer.byteLength(body, "utf8") > MAX_BYTES) {
        try { fs.unlinkSync(file); } catch { /* absent or not removable: load is still best-effort */ }
        return true;
      }
    }

    fs.mkdirSync(path.dirname(file), { recursive: true });
    temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, body, { mode: 0o600 });
    fs.renameSync(temp, file);
    return trimmed;
  } catch {
    if (temp) {
      try { fs.unlinkSync(temp); } catch { /* best-effort cleanup */ }
    }
    // Presentation enrichment is optional and must never block a session.
    return false;
  }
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
