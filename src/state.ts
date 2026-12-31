import type { TaskId } from "murmur-sdk-ts";
import type { ToolOutcome } from "./components/toolRegistry.js";
import type { AttachmentRef } from "./attachments.js";

// ── Diff types ────────────────────────────────────────────────────────────────

export interface DiffLine {
  type: "added" | "removed" | "context";
  content: string;    // raw code text (no leading +/-/space)
  newNo?: number;     // line number in the new file (present for context + added)
  oldNo?: number;     // line number in the old file (present for context + removed)
}

export interface DiffHunk {
  header: string;     // "@@ -l,s +l,s @@ optional context"
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;                                              // file path (new path for renames)
  oldPath?: string;                                         // original path, renames only
  status: "modified" | "added" | "deleted" | "renamed";
  language?: string;                                        // syntax-highlight hint
  hunks: DiffHunk[];
}

// ── DisplayItem ───────────────────────────────────────────────────────────────

export type DisplayItem =
  | { kind: "text"; content: string; complete: boolean }
  | { kind: "thinking"; content: string; complete: boolean }
  | {
      kind: "tool";
      source: string;
      summary: string;
      fenceSource: string | null | undefined;
      outcome: ToolOutcome | undefined;
      /** The images the call returned, as its artifact frame listed them; absent for none. */
      attachments?: AttachmentRef[];
    }
  /**
   * A tool call the model is still writing. Lives only in the live frame; the
   * artifact that answers it replaces it, and it never reaches a `Message`.
   */
  | { kind: "pending"; toolCallId: string; toolName: string; inputBytes: number | undefined };

export type TaskState =
  | { status: "idle" }
  | { status: "working"; taskId: TaskId; items: DisplayItem[] }
  | { status: "input-required"; taskId: TaskId; prompt: string; items: DisplayItem[] }
  | { status: "completed"; taskId: TaskId; response?: string }
  | { status: "failed"; taskId: TaskId; reason: string }
  | { status: "unknown"; taskId: TaskId; raw: string };

/** The compact row of a send a `/` entry made: `line` is `/<address> <arguments>`. */
export interface SlashInvocation {
  line: string;
  source: string;
}

export type Message =
  | {
      id: string;
      role: "user";
      /** Exactly what was sent, without the turn reminder. */
      text: string;
      refused?: true;
      /** A send a `/` entry made: the transcript shows `line · source` in place of `text`. */
      invocation?: SlashInvocation;
      /** The task this message started or answered, once known. */
      taskId?: TaskId;
      /** A reply to a task's question: no turn is saved under it. */
      answer?: true;
    }
  | {
      id: string;
      role: "agent";
      taskId: TaskId;
      finalState: "completed" | "failed" | "cancelled";
      reason?: string;
      items: DisplayItem[];
      response?: string;
      /** Wall-clock time the task took, for the wrapped layout's summary line. */
      durationMs?: number;
      /**
       * Rebuilt from the recorded conversation on resume: it carries the turn's
       * answer only, so it is never saved as presentation history.
       */
      replayed?: true;
      /**
       * Settled from an open turn whose capsule ended (or whose task its door no longer
       * knows): rendered as interrupted, not failed. `finalState` stays "failed", so a
       * build that does not know this field still reads and shows the turn.
       */
      interrupted?: true;
      /**
       * A turn that is not saved in this conversation's file, because its prompt is unknown
       * or it ran in another conversation.
       */
      observed?: true;
    };

// ── State-transition helpers ─────────────────────────────────────────────────

/** The items without any tool call still being written. */
export function withoutPending(items: DisplayItem[]): DisplayItem[] {
  return items.filter((item) => item.kind !== "pending");
}

export function finalizeItems(items: DisplayItem[]): DisplayItem[] {
  const marked = withoutPending(items).map((item) =>
    (item.kind === "text" || item.kind === "thinking") && !item.complete
      ? { ...item, complete: true }
      : item,
  );
  return dedupeThinking(marked);
}

/** Remove consecutive thinking items with identical content (guards against re-emitted events). */
export function dedupeThinking(items: DisplayItem[]): DisplayItem[] {
  return items.filter((item, i) => {
    if (item.kind !== "thinking") return true;
    const prev = items[i - 1];
    return !(prev?.kind === "thinking" && prev.content === item.content);
  });
}
