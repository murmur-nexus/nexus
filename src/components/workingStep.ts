// The working line's phrase: what the turn is doing at this step, in present
// tense, read off the live frame's items. Each tool's own wording comes from its
// renderer in toolRegistry.ts; this file only decides which step is current.

import { truncateToWidth, visibleWidth, stripAnsi } from "../tui/index.js";
import type { DisplayItem } from "../state.js";
import { presentToolCall, toolHandOff } from "./toolRegistry.js";
import type { HandOff, PresentContext } from "./toolRegistry.js";

export interface StepContext {
  workdir: string | undefined;
  now: number;
  /** When the screen first saw each open hand-off, by its `callId`, in epoch ms. */
  openedAt: ReadonlyMap<string, number>;
}

/**
 * The hand-offs the turn is still waiting on: the run of finished hand-off calls
 * at the end of the items, looking past any text written since. Oldest first.
 */
export function openHandOffs(items: readonly DisplayItem[]): HandOff[] {
  const open: HandOff[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "text") continue;
    if (item.kind !== "tool") break;
    const handOff = toolHandOff(item.source, item.summary, item.fenceSource);
    if (handOff === undefined) break;
    open.unshift(handOff);
  }
  return open;
}

/** The step in progress, as the working line names it. */
export function describeCurrentStep(items: readonly DisplayItem[], context: StepContext): string {
  if (items.length === 0) return "Thinking";
  // Any call still in flight is the step, even when a parallel call after it was
  // answered first.
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    // No stream event carries a call's input, only its size, so the phrase is the bare one.
    if (item.kind === "pending") {
      return presentToolCall(item.toolName, undefined, { workdir: context.workdir, earlier: finishedToolsBefore(items, i) });
    }
  }
  const last = items[items.length - 1];
  if (last.kind === "thinking") return "Thinking";
  if (last.kind === "text" && !last.complete) return "Writing the answer";
  const open = openHandOffs(items);
  if (open.length > 0) {
    const since = Math.min(...open.map((h) => context.openedAt.get(h.callId) ?? context.now));
    const seconds = Math.max(0, Math.floor((context.now - since) / 1000));
    return `Waiting on ${joinNames(open.map((h) => h.name))}, ${seconds}s`;
  }
  return last.kind === "text" ? "Writing the answer" : "Thinking";
}

/** The finished tool items before index `end`, oldest first, as PresentContext.earlier takes them. */
export function finishedToolsBefore(items: readonly DisplayItem[], end: number): NonNullable<PresentContext["earlier"]> {
  const out: { source: string; summary: string; fenceSource: string | null | undefined }[] = [];
  for (const item of items.slice(0, end)) {
    if (item.kind === "tool") out.push({ source: item.source, summary: item.summary, fenceSource: item.fenceSource });
  }
  return out;
}

/** `a`, `a and b`, `a, b and c`. */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The working line: `  <mark> <phrase> <tail>`, dimmed after the mark, never
 * wider than `width` and never more than one row. The phrase gives up columns
 * first, cut with `…`, so the tail stays whole; when not even one column of
 * phrase fits beside the tail, the whole line is cut instead. `mark` comes
 * styled and `light` styles the phrase once it has been cut.
 */
export function formatWorkingLine(
  mark: string,
  phrase: string,
  tail: string,
  width: number,
  light: (phrase: string) => string = (p) => p,
): string {
  const DIM = "\x1b[2m";
  const RESET = "\x1b[0m";
  // A path or a command can carry a newline or a tab; the line is one row.
  phrase = phrase.replace(/\s+/g, " ");
  tail = tail.replace(/\s+/g, " ");
  const fixed = 2 + visibleWidth(mark) + 1 + 1 + visibleWidth(tail);
  const room = width - fixed;
  if (visibleWidth(phrase) <= room) {
    return `  ${mark}${RESET}${DIM} ${light(phrase)} ${tail}${RESET}`;
  }
  if (room >= 2) {
    const cut = `${truncateToWidth(phrase, room - 1)}…`;
    return `  ${mark}${RESET}${DIM} ${light(cut)} ${tail}${RESET}`;
  }
  const whole = `  ${stripAnsi(mark)} ${phrase} ${tail}`;
  if (width <= 0) return "";
  return `${DIM}${truncateToWidth(whole, width - 1)}…${RESET}`;
}
