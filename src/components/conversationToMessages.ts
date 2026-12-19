import type { Conversation, ConversationMessage } from "../client.js";
import { finalizeItems } from "../state.js";
import type { Message, DisplayItem } from "../state.js";
import { classifyToolArtifact } from "./toolRegistry.js";
import { FENCE_OPEN_PREFIX, stripUntrustedFence } from "../untrustedFence.js";
import { stripTurnReminder } from "../turnReminder.js";

// ── Scrollback replay ────────────────────────────────────────────────────────

function rawText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        typeof block === "object" && block !== null && typeof (block as Record<string, unknown>).text === "string"
          ? ((block as Record<string, unknown>).text as string)
          : undefined,
      )
      .filter((t): t is string => t !== undefined)
      .join("");
  }
  return "";
}

function extractText(content: unknown): string {
  return stripTurnReminder(stripUntrustedFence(rawText(content)));
}

// The capsule fences what the user typed as `task:event`. A user-role message
// without that fence was inserted by a hook (a compaction summary, injected
// context) and belongs to the turn it was inserted into.
const PROMPT_FENCE = `${FENCE_OPEN_PREFIX}task:event>`;

function isFencedPrompt(m: ConversationMessage): boolean {
  return m.role === "user" && rawText(m.content).startsWith(PROMPT_FENCE);
}

/** The blocks of a message's content, a plain string read as one text block. */
function contentBlocks(content: unknown): Record<string, unknown>[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.filter((b): b is Record<string, unknown> => typeof b === "object" && b !== null);
}

/** `tool:<name>` from a fenced tool result, the way the live artifact names its source. */
function fenceSourceOf(text: string): string | null {
  if (!text.startsWith(FENCE_OPEN_PREFIX)) return null;
  const end = text.indexOf(">\n", FENCE_OPEN_PREFIX.length);
  return end === -1 ? null : text.slice(FENCE_OPEN_PREFIX.length, end);
}

/** The creation time a record message id (`msg_` + UUIDv7) carries, in ms. */
function recordedAtMs(id: string | undefined): number | undefined {
  const m = id?.match(/^msg_([0-9a-f]{12})7[0-9a-f]{19}$/);
  return m ? parseInt(m[1], 16) : undefined;
}

interface ReplayTurn {
  start: number;
  startedAt: number | undefined;
  endedAt: number | undefined;
  items: DisplayItem[];
  /** Tool calls still waiting for their result, in the order they were made. */
  pendingCalls: string[];
  hasSteps: boolean;
}

/**
 * One assistant message's blocks, as the live stream would have itemised them.
 * Adjacent blocks of one kind are one item, as streamed deltas are, and are
 * joined before the fence is stripped since a fence can span them.
 */
function addAssistantSteps(turn: ReplayTurn, m: ConversationMessage): void {
  let run: { kind: "text" | "thinking"; raw: string } | undefined;
  const flush = () => {
    const content = run ? stripUntrustedFence(run.raw) : "";
    if (run && content.trim()) turn.items.push({ kind: run.kind, content, complete: true });
    run = undefined;
  };
  for (const block of contentBlocks(m.content)) {
    if (block.type === "tool_call" || block.type === "tool_use") {
      flush();
      turn.pendingCalls.push(typeof block.name === "string" ? block.name : "tool");
      continue;
    }
    if (typeof block.text !== "string") continue;
    const kind = block.type === "thinking" ? "thinking" : "text";
    if (run?.kind !== kind) flush();
    run = { kind, raw: (run?.raw ?? "") + block.text };
  }
  flush();
}

/** A tool result, as the artifact the live stream would have shown for it. */
function addToolResult(turn: ReplayTurn, m: ConversationMessage): void {
  const summary = rawText(m.content);
  const fenceSource = fenceSourceOf(summary);
  const calledName = turn.pendingCalls.shift();
  const source = fenceSource?.startsWith("tool:") ? fenceSource.slice("tool:".length) : (calledName ?? "tool");
  if (!classifyToolArtifact(source, summary, fenceSource)) return;
  // The record keeps no outcome (`is_error` is not surfaced), so no bracket.
  turn.items.push({ kind: "tool", source, summary, fenceSource, outcome: undefined });
}

/**
 * Maps a recorded Conversation into the app's scrollback Message[], one agent
 * message per turn.
 *
 * The record is the model's own message log: a turn is the prompt followed by
 * every assistant step and tool result it took. Those steps are rebuilt into
 * the items the live stream would have produced: thinking, narration, tool
 * calls and the answer. What only the live stream carried (tool outcomes,
 * narration a hook emitted) is missing; the presentation history restores it
 * where it has the turn. A record in which no prompt is fenced (fencing off)
 * treats every user message as a prompt.
 */
export function conversationToMessages(conversation: Conversation): Message[] {
  const fenced = conversation.messages.some(isFencedPrompt);
  const isPrompt = (m: ConversationMessage) => (fenced ? isFencedPrompt(m) : m.role === "user");

  const out: Message[] = [];
  let turn: ReplayTurn | undefined;
  const closeTurn = () => {
    if (!turn?.hasSteps) return;
    const { start, startedAt, endedAt } = turn;
    const durationMs = startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt ? endedAt - startedAt : undefined;
    out.push({
      id: `resume-a-${start}`,
      role: "agent",
      taskId: `resumed-${start}`,
      finalState: "completed",
      items: finalizeItems(turn.items),
      ...(durationMs !== undefined ? { durationMs } : {}),
      replayed: true,
    });
  };
  const open = (start: number, m: ConversationMessage): ReplayTurn => ({
    start,
    startedAt: recordedAtMs(m.id),
    endedAt: undefined,
    items: [],
    pendingCalls: [],
    hasSteps: false,
  });

  conversation.messages.forEach((m, i) => {
    if (isPrompt(m)) {
      closeTurn();
      out.push({ id: `resume-u-${i}`, role: "user", text: extractText(m.content) });
      turn = open(i, m);
      return;
    }
    if (m.role === "user") return;
    turn ??= open(i, m);
    turn.hasSteps = true;
    turn.endedAt = recordedAtMs(m.id) ?? turn.endedAt;
    if (m.role === "assistant") addAssistantSteps(turn, m);
    else if (m.role === "tool") addToolResult(turn, m);
  });
  closeTurn();
  return out;
}
