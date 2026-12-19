import { type Component, wrapTextWithAnsi, truncateToWidth, visibleWidth } from "../tui/index.js";
import type { DisplayItem } from "../state.js";
import type { ThinkingLayout } from "../config.js";
import { renderToolArtifact, renderPendingToolCall, isOutputlessShellChain, appendRepeatCount, formatOutcomeBracket } from "./toolRegistry.js";
import { renderMarkdown } from "../renderMarkdown.js";
import { DEFAULT_ARTIFACTS, toolNameOf } from "../artifactNames.js";
import { attachmentLine as defaultAttachmentLine, type AttachmentRef } from "../attachments.js";

// Column layout — matches UserMessage and InputArea:
//
//   col 0  col 1  col 2  col 3  col 4 …
//                  ●      (spc)  step heading    ← ● at col 2, text at col 4
//                  ◉      (spc)  the answer      ← ◉ at col 2, text at col 4
//                                continuation    ← 4-space indent, also at col 4
//                  ·      (spc)  tool name (dim) ← · at col 2, text at col 4
//
// All icons sit at col 2 and all text starts at col 4, matching the
// "  › " prefix used in UserMessage and InputArea.
// ● (U+25CF) is treated as 1 column wide in all modern Western terminals.

/**
 * The marker on the step in progress, cycled to show it is still going. The
 * sequence swells and settles — `· • ● • ·` — and is stored without the repeated
 * endpoint so the cycle is even in both directions. Its resting frame is the
 * same `·` a finished step keeps, so a step does not jump when it completes.
 */
export const PULSE_FRAMES = ["·", "•", "●", "•"] as const;

/**
 * The mark on answer text still arriving. It turns while the words come in and
 * is replaced by the settled ◉ when they stop, so the bullet itself says whether
 * what is under it is finished.
 */
export const STREAM_FRAMES = ["◐", "◓", "◑", "◒"] as const;

/** Ticks per pulse frame. The pulse is a breath; the stream mark is a turn. */
export const PULSE_TICKS_PER_FRAME = 4;

/** One unit of the frame: its lines, and whether they are work or words. */
interface Block {
  lines: string[];
  /** True for a tool call, or for the block standing for a run of them. */
  step: boolean;
  /** True for a step that draws one line or is a chain with no output, which
   *  sits against its neighbours without a blank line. Never for said text. */
  flush: boolean;
  /** The image lines among `lines`: where each is, and the attachment it stands for. */
  images?: { offset: number; ref: AttachmentRef }[];
}

/** The rows a task draws, and which of them are image lines. */
interface AgentTaskLayout {
  lines: string[];
  images: { offset: number; ref: AttachmentRef }[];
}

/** The gutter an image line hangs from, under its tool row. */
const IMAGE_GUTTER = "    ⎿ ";

/** The columns an image line's text has at `width`. */
export function imageRoom(width: number): number {
  return Math.max(0, width - visibleWidth(IMAGE_GUTTER));
}

/** One dim image line under a tool row, cut to the width. */
export function imageRow(text: string, width: number): string {
  const room = Math.max(0, width - visibleWidth(IMAGE_GUTTER));
  const label = visibleWidth(text) > room ? `${truncateToWidth(text, Math.max(0, room - 1))}…` : text;
  return `\x1b[2m${IMAGE_GUTTER}${label}\x1b[0m`;
}

interface AgentTaskOptions {
  /**
   * The text item that is the turn's answer. Only that one is bulleted: the text
   * between steps narrates the work, and marking every block as though each were
   * the conclusion leaves no way to see which one is. Absent means no block is
   * the answer yet — which is the case for as long as the task is running.
   */
  answerItem?: DisplayItem;
  /**
   * How much to show. `wrap` is the shorthand account: while working, the step
   * in progress and nothing else; once settled, narration reduced to the line
   * that names it. `linear` is the full record in arrival order, and the live
   * frame appends to it so what is on screen while the task runs is already what
   * the transcript will keep.
   */
  layout?: ThinkingLayout;
  /** The line an attachment draws under its tool row, in `width` columns. Default: as not yet fetched. */
  attachmentLine?: (ref: AttachmentRef, width: number) => string;
}

export class AgentTask implements Component {
  private answerItem?: DisplayItem;
  private layout: ThinkingLayout;
  private tick = 0;
  private attachmentLine: (ref: AttachmentRef, width: number) => string;

  constructor(
    private status: "working" | "completed" | "failed" | "cancelled",
    private items: DisplayItem[],
    options: AgentTaskOptions = {},
  ) {
    this.answerItem = options.answerItem;
    this.layout = options.layout ?? "wrap";
    this.attachmentLine = options.attachmentLine ?? ((ref) => defaultAttachmentLine(ref, { state: "unfetched" }));
  }

  updateStatus(status: "working" | "completed" | "failed" | "cancelled"): void {
    this.status = status;
  }

  updateItems(items: DisplayItem[]): void {
    this.items = items;
  }

  /** Advances every animation this component draws, off one clock. */
  setTick(tick: number): void {
    this.tick = tick;
  }

  /**
   * The marker for the commands still running, or undefined when what is being
   * drawn is not them.
   *
   * Only a tool call pulses. A heading rests on ● and the pulse rests on ·, so
   * pulsing one would make it jump the moment a command started under it — and
   * a heading is not what is running anyway, it is what the running is for.
   * `holdsNewest` rather than the item itself because one block can stand for
   * several identical calls: the pulse belongs to the block the newest is in.
   */
  private pulseMarker(holdsNewest: boolean): string | undefined {
    if (this.status !== "working" || !holdsNewest) return undefined;
    return PULSE_FRAMES[Math.floor(this.tick / PULSE_TICKS_PER_FRAME) % PULSE_FRAMES.length];
  }


  /**
   * While the task runs, the live frame shows the step it is on and the
   * reasoning that led there — the most recent tool call and the most recent
   * thinking block — so it stays the height of what is happening now rather than
   * growing with everything that already has. Earlier steps fold away as the
   * next begins.
   *
   * A settled task renders every item it was given: what it shows once finished
   * is the transcript's decision, not this component's.
   */
  /** Whether `item` is the block to bullet as the answer. */
  /**
   * The block of text the reader is meant to be looking at: while the task runs,
   * whatever is arriving now; once it has settled, the answer. It is the one
   * block shown in full with a bullet — the rest narrates a step and, under
   * wrap, is reduced to the line that names it.
   */
  private focusText(): DisplayItem | undefined {
    if (this.status !== "working") return this.answerItem;
    // Only text with nothing after it. A block the model has already moved on
    // from — a command ran after it — narrated a step; it is not what is being
    // written now and will not be the block carrying the settled mark, so it
    // should not carry the turning one either.
    const last = this.items[this.items.length - 1];
    return last?.kind === "text" ? last : undefined;
  }

  /** Turning while the block is still arriving, settled once it is the answer. */
  private textBullet(item: DisplayItem): string | null {
    if (item !== this.focusText()) return null;
    return this.status === "working"
      ? `\x1b[38;5;214m${STREAM_FRAMES[this.tick % STREAM_FRAMES.length]}\x1b[0m`
      : "\x1b[32m◉\x1b[0m";
  }

  private visibleItems(): DisplayItem[] {
    if (this.status !== "working") return this.items;
    // The end-of-turn diff summary is not a step. It arrives just before the
    // task settles and is as tall as the edit, so showing it here would put a
    // whole file on screen for the instant before the steps fold away.
    const steps = this.items.filter((it) => !isTurnSummary(it));

    // The current step only: the latest thing the model said, and the commands
    // it has run since saying it. That is the shape the settled transcript has —
    // a line, then the work under it — so the live frame reads the same way
    // while it happens, and each step replaces the one before rather than
    // stacking. Earlier narration below a running command would put the two in
    // the wrong order.
    // Linear shows the record as it arrives, so the live frame appends: what is
    // on screen while the task runs is already what the transcript will keep.
    if (this.layout === "linear") return steps;

    // Anchored on the latest thing said that has something to show. A block
    // that renders to nothing — a reasoning block that arrived without its
    // text, or one whose first chunk is still empty — would otherwise become
    // the anchor and leave the frame blank above the working line, hiding the
    // step that is still what the task is on.
    const isStep = (it: DisplayItem) => it.kind === "tool" || it.kind === "pending";
    const lastSaid = steps.map((it) => !isStep(it) && saysSomething(it)).lastIndexOf(true);
    let current: DisplayItem[];
    if (lastSaid === -1) {
      const lastTool = steps.map(isStep).lastIndexOf(true);
      current = lastTool === -1 ? [] : steps.slice(lastTool, lastTool + 1);
    } else {
      current = steps.slice(lastSaid).filter((it) => isStep(it) || saysSomething(it));
    }
    // A call the model is still writing is a step in progress wherever it sits,
    // so parallel calls each keep their row instead of only the newest showing.
    const shown = new Set(current);
    return steps.filter((it) => shown.has(it) || it.kind === "pending");
  }

  render(width: number): string[] {
    return this.layoutRows(width).lines;
  }

  /** The rows {@link render} draws, with where each image line landed in them. */
  layoutRows(width: number): AgentTaskLayout {
    const visible = this.visibleItems();
    const blocks = this.buildBlocks(visible, width);

    const lines: string[] = [];
    const images: AgentTaskLayout["images"] = [];
    for (let i = 0; i < blocks.length; i++) {
      for (const image of blocks[i].images ?? []) images.push({ offset: lines.length + image.offset, ref: image.ref });
      lines.push(...blocks[i].lines);
      if (!packed(blocks[i], blocks[i + 1])) lines.push("");
    }
    return { lines, images };
  }

  /**
   * The frame as blocks, one per thing it shows: a reasoning heading, a block of
   * text, a tool call — or, where the model made the same call several times
   * over, one block standing for the run of them.
   */
  private buildBlocks(visible: DisplayItem[], width: number): Block[] {
    const blocks: Block[] = [];
    for (let i = 0; i < visible.length; i++) {
      const item = visible[i];
      if (item.kind === "pending") {
        // Every pending call is in progress, so each pulses, not only the newest.
        const lines = renderPendingToolCall(item.toolName, item.inputBytes, width, this.pulseMarker(true));
        blocks.push({ lines, step: true, flush: true });
        continue;
      }
      if (item.kind !== "tool") {
        const said = this.renderSaid(item, width);
        if (said.length > 0) blocks.push({ lines: said, step: false, flush: false });
        continue;
      }
      // Tool sub-item — each registered renderer formats its own lines
      // (a single dim bullet, or a full code block for diffs, etc.).
      const repeats = repeatRun(visible, i, width);
      const lines = renderToolArtifact(item.source, item.summary, width, {
        fenceSource: item.fenceSource,
        outcome: item.outcome,
        marker: this.pulseMarker(i + repeats === visible.length),
      });
      if (repeats > 1 && lines.length > 0) {
        lines[0] = appendRepeatCount(lines[0], repeats, width);
      }
      // One line per image the call returned, under whatever its renderer drew.
      const images: Block["images"] = [];
      for (const ref of item.attachments ?? []) {
        images.push({ offset: lines.length, ref });
        lines.push(imageRow(this.attachmentLine(ref, imageRoom(width)), width));
      }
      const flush = lines.length === 1
        || (images.length === 0 && isOutputlessShellChain(item.source, item.summary, item.fenceSource));
      blocks.push({ lines, step: true, flush, images });
      i += repeats - 1;
    }
    return blocks;
  }

  /** The lines for something the model said, without the space around them. */
  private renderSaid(item: Exclude<DisplayItem, { kind: "tool" | "pending" }>, width: number): string[] {
    if (item.kind === "thinking") {
      // Reasoning is worth having and not worth reading in full: a model
      // narrates several paragraphs to decide on one command. Only the line it
      // opens with is shown — that is the model's own heading for what it is
      // about to do, which is the part that says anything.
      const heading = thinkingHeading(item.content);
      if (heading === "") return [];
      // Bold white: this names the step, and is the line the eye should land on
      // while the task works.
      return wrapHeading(heading, width).map((row, i) => (i === 0 ? `  \x1b[1m● ${row}\x1b[0m` : `    \x1b[1m${row}\x1b[0m`));
    }

    if (this.layout === "wrap" && item !== this.focusText()) {
      // Shorthand: text that is not the answer narrates a step, and wrap shows
      // the line that names it rather than the paragraphs behind it. Left at
      // the default foreground — it is something the model said to the
      // developer, not chrome, and dimming it filed it with the machinery.
      const heading = thinkingHeading(item.content);
      return heading === "" ? [] : wrapHeading(heading, width).map((row) => `  ${row}`);
    }

    // Render the full accumulated content as markdown. The entire string is
    // always re-parsed from scratch so markdown spanning multiple streaming
    // chunks is handled correctly (e.g. bold that opens in one chunk and
    // closes in the next).
    const mdLines = renderMarkdown(item.content, Math.max(0, width - 4));

    // Append streaming cursor ▋ to the last visible line (after rendering,
    // not in the source — inserting into the source would corrupt trailing
    // markdown markers like * or ```).
    let renderLines: string[];
    if (!item.complete) {
      const lastVis = mdLines.reduceRight(
        (found, line, i) => (found === -1 && line !== "" ? i : found),
        -1,
      );
      if (lastVis >= 0) {
        renderLines = [...mdLines];
        renderLines[lastVis] = renderLines[lastVis] + "▋";
      } else {
        renderLines = ["▋"];
      }
    } else {
      renderLines = mdLines.length > 0 ? mdLines : [""];
    }

    // Apply column layout: "  ◉ " prefix on the first visible line of the
    // answer, "    " indent everywhere else; blank separators pass through.
    const lines: string[] = [];
    let pending = this.textBullet(item);
    for (const line of renderLines) {
      if (line === "") {
        lines.push("");
      } else if (pending !== null) {
        lines.push(`  ${pending} ${line}`);
        pending = null;
      } else {
        lines.push(`    ${line}`);
      }
    }
    return lines;
  }
}

/**
 * Whether two adjacent blocks sit line on line rather than with a blank between
 * them. A sequence of one-line steps is a list of what was done and reads as
 * one; a blank between each doubles the height of the run to say nothing.
 * A chained command with no output counts as one: its lines are the command.
 * Anything taller — a command with its output, a diff — keeps its own space, and so does everything the model said.
 */
function packed(block: Block, next: Block | undefined): boolean {
  if (next === undefined) return false;
  return block.flush && next.flush;
}

/**
 * How many consecutive tool items from `start` say exactly the same thing.
 *
 * Matching is on the rendered label alone, before any marker or outcome bracket,
 * so it turns on nothing but the items and the width. That matters beyond
 * tidiness: SessionScreen renders a message twice, once for its rows and once to
 * find where its fold lines landed, and the two passes have to agree on how many
 * lines it drew.
 *
 * An item whose outcome earns a bracket is never folded into a run, which is why
 * a run needs no bracket of its own — the calls it stands for are the ones that
 * had nothing to report beyond having happened.
 */
function repeatRun(visible: DisplayItem[], start: number, width: number): number {
  const label = foldableLabel(visible[start], width);
  if (label === null) return 1;
  let n = 1;
  while (start + n < visible.length && foldableLabel(visible[start + n], width) === label) n++;
  return n;
}

/** The one line a tool item draws (or the lines of an outputless shell chain), or null when it is not something to fold into
 *  a count: not a tool call, more than one line (a diff, a command with output),
 *  or an outcome worth a bracket. */
function foldableLabel(item: DisplayItem, width: number): string | null {
  if (item.kind !== "tool") return null;
  if (formatOutcomeBracket(item.outcome) !== undefined) return null;
  // Each image is its own thing to open, so a call that returned one never folds into a count.
  if (item.attachments && item.attachments.length > 0) return null;
  const lines = renderToolArtifact(item.source, item.summary, width, { fenceSource: item.fenceSource });
  if (lines.length === 1) return lines[0];
  // A chain with no output is only its commands, so a run of the same one folds.
  if (lines.length > 1 && isOutputlessShellChain(item.source, item.summary, item.fenceSource)) {
    return lines.join("\n");
  }
  return null;
}

/** A heading wrapped to the text column, so nothing it says is lost to a cut. */
function wrapHeading(text: string, width: number): string[] {
  return wrapTextWithAnsi(text, Math.max(1, width - 4));
}

/** Whether something the model said has any text to draw. */
function saysSomething(item: DisplayItem): boolean {
  if (item.kind === "tool" || item.kind === "pending") return false;
  return item.kind === "thinking" ? thinkingHeading(item.content) !== "" : item.content.trim() !== "";
}

/** Whether an item summarises the whole turn rather than one step within it. */
function isTurnSummary(item: DisplayItem): boolean {
  return item.kind === "tool" && item.source === toolNameOf(DEFAULT_ARTIFACTS.hookDiffSummary);
}

/**
 * The one line worth showing from a reasoning block: the heading the model opens
 * with, or failing that its first sentence.
 *
 * Emphasis markers are stripped rather than rendered — a `**heading**` is the
 * model's own formatting of a line that is already dimmed and already a heading
 * by position, so honouring the markup would only add noise.
 */
export function thinkingHeading(content: string): string {
  const firstLine = content.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  const plain = firstLine
    .replace(/^#{1,6}\s*/, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$)/g, "$1$2")
    .trim();
  // A block that opens straight into prose has no heading; its first sentence
  // stands in, so something still names the step.
  if (plain.length <= 80) return plain;
  const sentenceEnd = plain.search(/[.!?](\s|$)/);
  return sentenceEnd > 0 && sentenceEnd <= 80 ? plain.slice(0, sentenceEnd + 1) : plain;
}
