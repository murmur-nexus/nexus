import { execFile } from "node:child_process";
import type { Terminal } from "./terminal.js";
import type { InputHandler, ReplyListener } from "./terminal.js";
import type { KeyEvent, MouseEvent } from "./keys.js";
import { registerKeybinding, dispatchKeybinding } from "./keybindings.js";
import { visibleWidth, truncateToWidth, sliceColumns, contentStartColumn, isFrameRow, isWrapRow } from "./utils.js";
import { copyViaHelper, osc52, wrapForTmux } from "./clipboard.js";
import {
  computeDiff,
  composeFrame,
  buildPatchSequence,
  trimHistory,
  clampScrollTop,
  scrollPageUp,
  scrollPageDown,
  scrollIndicator,
  wheelStep,
  MAX_HISTORY_ROWS,
} from "./screen.js";
import { debugSinks, formatFrameLine } from "./debugLog.js";

// ── Component interface ───────────────────────────────────────────────────────

/** A screen cell: 0-based column and row of the terminal. */
interface Point {
  x: number;
  y: number;
}

/**
 * A selection endpoint: a display column and an absolute scrollback row, where
 * row `history.length + k` is the k-th row of the live frame. Absolute rather
 * than a screen row so the view can scroll under a drag in progress — and so a
 * selection that runs off the top of the screen still knows what it covers.
 */
interface Anchor {
  x: number;
  row: number;
}

// An OSC 52 payload larger than this is refused by common terminals (and by
// tmux), so a runaway selection is dropped rather than emitted as garbage.
const MAX_CLIPBOARD_BYTES = 64_000;

// Long enough to notice, short enough not to become part of the furniture.
const NOTICE_MS = 2000;

export interface Component {
  render(width: number): string[];
  invalidate?(): void;
  /**
   * A click on one of the rows this component returned from its last render:
   * `row` indexes those lines, `x` is the screen column. Returns whether it
   * was acted on.
   */
  handleClick?(x: number, row: number): boolean;
}

export interface Focusable extends Component {
  focused: boolean;
  handleInput(event: KeyEvent): { consume: boolean } | void;
}

/**
 * One image drawn by the terminal itself, at a screen cell. The escapes are written after
 * a frame is flushed, never between rows the diff renderer manages; see TUI.showImage.
 */
export interface ImagePlacement {
  /** Identity: showing a placement with the same key again writes nothing. */
  key: string;
  /** 0-based screen row and column of the image's top-left cell. */
  row: number;
  col: number;
  /** The escapes that draw it, written in order with the cursor at that cell. */
  draw: readonly string[];
  /** The escape that removes it, for a protocol that keeps images apart from the text. */
  erase?: string;
  /** Under tmux: ask tmux to redraw its client once the image is taken down. */
  tmux?: boolean;
}

/** Writes queries to the terminal and hears its replies. */
export interface QueryChannel {
  write(data: string): void;
  addReplyListener(listener: ReplyListener): () => void;
}

/** Asks tmux to redraw its client, without waiting and without keeping the process alive. */
function refreshTmuxClient(): void {
  try {
    const child = execFile("tmux", ["refresh-client"], { timeout: 2000 }, () => {});
    child.unref();
  } catch {
    // tmux gone: nothing left to redraw.
  }
}

// A drag held against the top or bottom edge scrolls the view under it, at one
// line per tick. Slow enough that a line can be seen going past and released on,
// fast enough to cross a screenful in a couple of seconds.
const AUTOSCROLL_LINES = 1;
const AUTOSCROLL_MS = 60;

/**
 * How long resize events must stop before the width counts as settled and
 * {@link TUI.onWidthChange} fires. A dragged window edge sends a stream of
 * events; laying all of history out again for each one would be wasted on
 * sizes that last a few milliseconds.
 */
export const RESIZE_SETTLE_MS = 150;

// ── TUI renderer ─────────────────────────────────────────────────────────────
//
// Rendering model
// ───────────────
// TUI keeps a single virtual model of the currently-displayed screen: exactly
// `terminal.height` row strings (see composeFrame in screen.ts). Every frame:
//
//   1. Following the live end, the tail of `history` (rows pushed via commit(),
//      capped at MAX_HISTORY_ROWS) is followed by the live tree's freshly-
//      rendered lines (`child.render(width)` for every child, every frame —
//      never reused from a previous frame), tail-clamped to the terminal
//      height and blank-padded at the top when short, producing `frame`.
//   2. Scrolled back, `frame` is the window of `history` at `scrollTop`, and
//      no child renders at all: none of the live tree is on screen, and a wheel
//      tick has to cost a slice of history, not a render of everything.
//   3. `frame` is diffed row-by-row against the previously-committed frame.
//      Only the rows whose content changed are rewritten, wrapped once in a
//      terminal synchronized-update block (CSI ?2026h…?2026l) so a partial
//      write is never visible.
//
// Once a committed row scrolls past the top of the visible height it is no
// longer part of `frame` and is never redrawn — same as real scrollback, but
// there is no way to scroll back to see it (the alternate screen buffer has
// no history of its own).
//
// Resize has two speeds. Every resize event discards the previous frame, so
// the next render repaints every row — live tree at the new width, history rows
// cut to it — in one synchronized-update block: a window edge being dragged
// never shows a torn screen. History itself is not touched then. Committed rows
// were laid out at the width they were committed at, and only their owner can
// lay them out again, so once the events stop for RESIZE_SETTLE_MS and the width
// differs from the one history was last laid out at, onWidthChange tells the
// owner once, and the owner hands back new rows through replaceHistory.

export class TUI {
  private children: Component[] = [];
  private history: string[] = [];
  private previousFrame: string[] = [];
  private scrollTop: number | null = null;
  // Anchor/head of the current selection, or null for none. Mouse reporting is
  // on for the wheel's sake, which means the terminal has handed its own
  // drag-to-select over to this process — so selection is drawn and copied here
  // instead of by the terminal.
  private selection: { anchor: Anchor; head: Anchor } | null = null;
  private selecting = false;
  // Where the pointer is during a drag, in screen cells, and which edge it is
  // parked against (0 for neither). Auto-scroll runs on a timer rather than off
  // drag events because a terminal reports motion only when the pointer changes
  // cell: held still against the bottom edge it sends nothing at all, which is
  // precisely when the view has to keep moving.
  private dragPoint: Point | null = null;
  private autoScrollDirection: -1 | 0 | 1 = 0;
  private autoScrollTimer: ReturnType<typeof setInterval> | null = null;
  // Transient line for the reserved status row.
  private notice: string | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;

  /** Told how much was copied, so the app can say so. Set by the owner. */
  onCopy: ((lineCount: number) => void) | null = null;
  /** A click on a scrollback row. Returns whether it was acted on. */
  onRowClick: ((historyRow: number) => boolean) | null = null;
  /**
   * The width settled at a value other than the one history was laid out at.
   * Fires once per burst of resize events, RESIZE_SETTLE_MS after the last; the
   * owner of history lays it out again and hands it back via replaceHistory.
   */
  onWidthChange: ((width: number) => void) | null = null;
  // The width history was last laid out at, as far as onWidthChange knows.
  private layoutWidth = 0;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  // Rows the last frame drew from children, needed to map a screen row back to
  // its scrollback index.
  private liveRowCount = 0;
  // Which child drew which live rows in the last frame, and the screen row of
  // live row 0. Null while scrolled back, when no live row is on screen.
  private liveLayout: { top: number; spans: { child: Component; start: number; count: number }[] } | null = null;
  private renderPending = false;
  // When the pending render was first asked for, for the render log's wait=.
  private renderRequestedAt = 0;
  private throttledTimer: ReturnType<typeof setTimeout> | null = null;
  // The last wheel tick, to tell a slow scroll from a fast one.
  private lastWheel: { direction: -1 | 1; at: number } | null = null;
  private focusedComponent: Focusable | null = null;
  private inputListeners: InputHandler[] = [];
  private running = false;
  // Rows clampForCommit cut at the terminal edge; read through clampedRows.
  private clamped = 0;
  // The image the terminal draws over the frame, and whether its escapes are on screen.
  private image: { placement: ImagePlacement; written: boolean } | null = null;
  // Set once an image is taken down under tmux: the next flush asks tmux to redraw.
  private tmuxRefreshDue = false;
  private rendering = false;
  /** Asks tmux to redraw its client; replaced in tests. */
  refreshTmux: () => void = refreshTmuxClient;

  constructor(private terminal: Terminal) {
    registerKeybinding("pageup", () => {
      this.pageUp();
      return { consume: true };
    });
    registerKeybinding("pagedown", () => {
      this.pageDown();
      return { consume: true };
    });
    registerKeybinding("wheelup", () => {
      this.wheelUp();
      return { consume: true };
    });
    registerKeybinding("wheeldown", () => {
      this.wheelDown();
      return { consume: true };
    });
    // Force a full repaint on demand, reachable from anywhere in a running
    // session. Deliberately does not consume the event, so InputArea's own
    // Ctrl+L-clears-input handling still runs via the fallback chain.
    registerKeybinding("ctrl+l", () => {
      this.requestRender(true);
    });
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  get width(): number { return this.terminal.width; }

  /** Rows the terminal has, for a component that has to fit a list to the screen. */
  get height(): number { return this.terminal.height; }

  addChild(child: Component): void { this.children.push(child); }

  removeChild(child: Component): void {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
  }

  setFocus(component: Focusable | null): void {
    if (this.focusedComponent) this.focusedComponent.focused = false;
    this.focusedComponent = component;
    if (component) component.focused = true;
  }

  /** The component setFocus last gave the keyboard to. */
  get focus(): Focusable | null { return this.focusedComponent; }

  addInputListener(handler: InputHandler): void { this.inputListeners.push(handler); }

  removeInputListener(handler: InputHandler): void {
    const idx = this.inputListeners.indexOf(handler);
    if (idx >= 0) this.inputListeners.splice(idx, 1);
  }

  get isScrolled(): boolean { return this.scrollTop !== null; }

  /**
   * Where queries to the terminal go and its replies come back, or null for a terminal
   * that does not pass replies on.
   */
  queryChannel(): QueryChannel | null {
    const terminal = this.terminal as Terminal & { addReplyListener?: Terminal["addReplyListener"] };
    if (typeof terminal.addReplyListener !== "function") return null;
    return {
      write: (data) => terminal.write(data),
      addReplyListener: (listener) => terminal.addReplyListener(listener),
    };
  }

  /**
   * Places one image over the frame. Its escapes are written once the next frame is
   * flushed, and again after every full repaint (a resize, Ctrl+L) — a repaint writes
   * over the cells an image may own — but never on an ordinary frame. A new placement
   * takes the old one down first and repaints every row, so no old pixels stay behind
   * under rows the diff would leave alone. While an image is placed the view follows the
   * live end, and scrolling does nothing.
   */
  showImage(placement: ImagePlacement): void {
    const current = this.image;
    if (current && current.placement.key === placement.key) return;
    if (current?.written && current.placement.erase) this.terminal.write(current.placement.erase);
    this.image = { placement, written: false };
    this.scrollTop = null;
    this.previousFrame = [];
    if (!this.rendering) this.requestRender();
  }

  /**
   * Takes the image down: its erase escape, then a full repaint, then — under tmux — a
   * redraw of tmux's client, run without waiting.
   */
  clearImage(): void {
    const current = this.image;
    if (!current) return;
    this.image = null;
    if (current.written && current.placement.erase) this.terminal.write(current.placement.erase);
    if (current.placement.tmux) this.tmuxRefreshDue = true;
    this.requestRender(true);
  }

  /** Whether an image is placed. */
  get imageShown(): boolean { return this.image !== null; }

  /**
   * Rows available to content. The bottom row of the screen is reserved for the
   * status line, so a notice has somewhere to appear that does not depend on
   * what is on screen — scrolled back, the live frame is not drawn at all, and a
   * notice rendered inside it would go unseen.
   */
  private get contentHeight(): number { return Math.max(1, this.terminal.height - 1); }

  /** Says something on the reserved row for a moment. */
  showNotice(text: string, ms = NOTICE_MS): void {
    this.notice = text;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.notice = null;
      this.noticeTimer = null;
      this.requestRender();
    }, ms);
    this.noticeTimer.unref?.();
    this.requestRender();
  }

  get historyLength(): number { return this.history.length; }

  /** A copy of scrollback rows `start` up to `end`, as committed. */
  historyRows(start = 0, end = this.history.length): string[] {
    return this.history.slice(start, end);
  }

  /**
   * Replaces the whole scrollback. Committed rows are otherwise immutable, but a
   * transcript entry that can be expanded and collapsed has to be redrawn in
   * place — so its owner re-renders every entry and hands the result back.
   *
   * `mapRow` says where an old row ended up, for a replacement that moves rows
   * (a new width): scrolled back, the view moves to wherever its top row went.
   * Without it the view keeps its row number. Following the live end stays so.
   */
  replaceHistory(lines: string[], mapRow?: (oldRow: number) => number): void {
    const oldScrollTop = this.scrollTop;
    this.history = trimHistory(this.clampForCommit(lines), MAX_HISTORY_ROWS);
    if (oldScrollTop !== null) {
      const top = mapRow ? mapRow(oldScrollTop) : oldScrollTop;
      this.scrollTop = clampScrollTop(top, this.history.length, this.contentHeight);
    }
    this.requestRender(true);
  }

  /**
   * The absolute row drawn at screen row 0 — negative when history is short
   * enough that composeFrame pads above it. Screen row `y` therefore shows row
   * `viewOrigin() + y`, which is the whole of the mapping between the two
   * coordinate systems: a change in the origin is exactly how far the text
   * under a fixed screen row has moved.
   */
  private viewOrigin(): number {
    if (this.scrollTop !== null) return this.scrollTop;
    // Unscrolled, composeFrame shows the tail of history+live, bottom-aligned.
    const height = this.contentHeight;
    const total = this.history.length + this.liveRowCount;
    const firstVisible = Math.max(0, total - height);
    const padding = Math.max(0, height - total);
    return firstVisible - padding;
  }

  /** The selection endpoint under a screen cell. */
  private anchorAt(point: Point): Anchor {
    return { x: point.x, row: this.viewOrigin() + point.y };
  }

  /**
   * The scrollback row drawn at screen row `y`, or null when that row is live
   * frame, padding, or off the end of history.
   */
  historyRowAt(y: number): number | null {
    const row = this.viewOrigin() + y;
    if (row < 0 || row >= this.history.length) return null;
    return row;
  }

  /**
   * The text of an absolute row, whether or not it is still on screen — which is
   * what lets a selection dragged past the edge copy more than one screenful.
   *
   * Committed rows are read from scrollback rather than from the frame as drawn:
   * the two hold the same text, and scrollback cannot be a repaint behind the
   * scroll position, since a scroll and the render that follows it are a tick
   * apart.
   */
  private rowText(row: number): string {
    if (row < 0) return "";
    if (row < this.history.length) return this.history[row] ?? "";
    // A live row is committed nowhere, so the frame is the only record of it —
    // and the only time one can be selected is while it is on screen. Bounded by
    // contentHeight, not by the frame: the frame's last row is the reserved
    // status line, and reading it here would put a notice on the clipboard.
    const y = row - this.viewOrigin();
    if (y >= 0 && y < this.contentHeight && y < this.previousFrame.length) {
      return this.previousFrame[y] ?? "";
    }
    return "";
  }


  pageUp(): void {
    if (this.image) return;
    const pageSize = Math.max(1, this.contentHeight - 1);
    this.scrollTop = scrollPageUp(this.scrollTop, this.history.length, this.contentHeight, pageSize);
    this.requestRender();
  }

  pageDown(): void {
    if (this.image) return;
    const pageSize = Math.max(1, this.contentHeight - 1);
    this.scrollTop = scrollPageDown(this.scrollTop, this.history.length, this.contentHeight, pageSize);
    this.requestRender();
  }

  // Mouse wheel scrolls a row per tick when the ticks are sparse, a few rows
  // per tick once they come close together — see wheelStep.
  wheelUp(): void {
    if (this.image) return;
    this.scrollTop = scrollPageUp(this.scrollTop, this.history.length, this.contentHeight, this.wheelLines(-1));
    this.requestRender();
  }

  wheelDown(): void {
    if (this.image) return;
    this.scrollTop = scrollPageDown(this.scrollTop, this.history.length, this.contentHeight, this.wheelLines(1));
    this.requestRender();
  }

  /** Rows this tick scrolls; a reversal starts again at one row. */
  private wheelLines(direction: -1 | 1): number {
    const now = Date.now();
    const gap = this.lastWheel?.direction === direction ? now - this.lastWheel.at : null;
    this.lastWheel = { direction, at: now };
    return wheelStep(gap);
  }

  /** Returns whether the event was consumed as selection input. */
  private handleMouse(m: MouseEvent): boolean {
    if (m.button !== 0) return false; // left button only
    // A selection paints rows the image may cover; with one placed, a click is the view's.
    if (this.image) return false;
    if (m.kind === "press") {
      this.stopAutoScroll();
      const at = this.anchorAt(m);
      this.selection = { anchor: at, head: { ...at } };
      this.selecting = true;
      this.dragPoint = { x: m.x, y: m.y };
      this.requestRender();
      return true;
    }
    if (m.kind === "drag") {
      if (!this.selecting || !this.selection) return false;
      this.dragPoint = { x: m.x, y: m.y };
      this.selection.head = this.anchorAt(m);
      this.updateAutoScroll(m.y);
      this.requestRender();
      return true;
    }
    // release
    this.stopAutoScroll();
    this.dragPoint = null;
    if (!this.selecting) return false;
    this.selecting = false;
    const text = this.selectedText();
    if (text) {
      this.copyToClipboard(text);
      const lineCount = text.split("\n").length;
      this.showNotice(`  \x1b[32m✓\x1b[0m \x1b[2mcopied ${lineCount} ${lineCount === 1 ? "line" : "lines"} to the clipboard\x1b[0m`);
      this.onCopy?.(lineCount);
      this.requestRender();
      return true;
    }
    // Selected nothing, so this was a click rather than a drag. Offer it to the
    // scrollback row or the live child under the pointer before discarding it.
    this.selection = null;
    const row = this.historyRowAt(m.y);
    if (row !== null) this.onRowClick?.(row);
    else this.clickLive(m.x, m.y);
    this.requestRender();
    return true;
  }

  /** Hands a click on screen row `y` to the child that drew it in the last frame. */
  private clickLive(x: number, y: number): void {
    const layout = this.liveLayout;
    if (!layout || this.scrollTop !== null || y < 0 || y >= this.contentHeight) return;
    const i = y - layout.top;
    const span = layout.spans.find((s) => i >= s.start && i < s.start + s.count);
    span?.child.handleClick?.(x, i - span.start);
  }

  /**
   * Which way a drag at screen row `y` should scroll the view, or 0 for neither.
   * The zone is the single row at each end of the content area, because a
   * terminal clamps the pointer to its own window: drag below the last row and
   * the reports keep arriving with that row's number, so there is nowhere
   * further out for a wider zone to catch. The reserved status row counts as the
   * bottom edge — by the time the pointer is on it, the intent is not in doubt.
   */
  private edgeDirection(y: number): -1 | 0 | 1 {
    if (y <= 0) return -1;
    if (y >= this.contentHeight - 1) return 1;
    return 0;
  }

  /** Starts, redirects, or stops the auto-scroll timer for a drag at row `y`. */
  private updateAutoScroll(y: number): void {
    const direction = this.edgeDirection(y);
    if (direction === 0) {
      this.stopAutoScroll();
      return;
    }
    if (direction === this.autoScrollDirection && this.autoScrollTimer) return;

    this.stopAutoScroll();
    this.autoScrollDirection = direction;
    // Move once on the event itself, so reaching the edge acts immediately
    // rather than after the first tick of the interval.
    if (!this.autoScrollStep()) {
      this.autoScrollDirection = 0;
      return;
    }
    this.autoScrollTimer = setInterval(() => {
      if (!this.selecting || !this.autoScrollStep()) this.stopAutoScroll();
    }, AUTOSCROLL_MS);
    // Never a reason to keep the process alive: this only runs while a mouse
    // button is held, and whatever ends the session ends the drag with it.
    this.autoScrollTimer.unref?.();
  }

  /**
   * Scrolls one step in the current auto-scroll direction, returning whether the
   * view actually moved — false at either end of history, which is what stops
   * the timer. The anchor needs no adjustment, being an absolute row; the head
   * is re-read from the stationary pointer, so the selection grows by exactly
   * the rows that passed under it.
   */
  private autoScrollStep(): boolean {
    if (this.autoScrollDirection === 0) return false;
    const before = this.viewOrigin();
    // Nothing above the top row means nothing to reveal — the origin is the
    // absolute index drawn at screen row 0, so rows exist above it only when it
    // is positive. Without this, a drag touching row 0 of a short session would
    // flip the view out of live-follow and jolt its text to the top of the
    // screen, having scrolled to reveal blank padding.
    if (this.autoScrollDirection < 0 && before <= 0) return false;
    this.scrollTop =
      this.autoScrollDirection < 0
        ? scrollPageUp(this.scrollTop, this.history.length, this.contentHeight, AUTOSCROLL_LINES)
        : scrollPageDown(this.scrollTop, this.history.length, this.contentHeight, AUTOSCROLL_LINES);
    if (this.viewOrigin() === before) return false;
    if (this.selection && this.dragPoint) this.selection.head = this.anchorAt(this.dragPoint);
    this.requestRender();
    return true;
  }

  private stopAutoScroll(): void {
    if (this.autoScrollTimer) {
      clearInterval(this.autoScrollTimer);
      this.autoScrollTimer = null;
    }
    this.autoScrollDirection = 0;
  }

  private clearSelection(): void {
    this.stopAutoScroll();
    this.dragPoint = null;
    this.selection = null;
    this.selecting = false;
    this.requestRender();
  }

  /** Selection with anchor/head put in reading order, or null if it spans no cells. */
  private orderedSelection(): { start: Anchor; end: Anchor } | null {
    if (!this.selection) return null;
    const { anchor, head } = this.selection;
    const forward = head.row > anchor.row || (head.row === anchor.row && head.x >= anchor.x);
    const start = forward ? anchor : head;
    const end = forward ? head : anchor;
    if (start.row === end.row && start.x === end.x) return null;
    return { start, end };
  }

  /** The plain text under the selection, on screen or scrolled past. */
  selectedText(): string {
    const sel = this.orderedSelection();
    if (!sel) return "";
    const out: string[] = [];
    for (let row = sel.start.row; row <= sel.end.row; row++) {
      const text = this.rowText(row);
      // A row that is all frame (a code block's language label) is not a line.
      if (isFrameRow(text)) continue;
      // Never before the content: the gutter is frame, not text.
      const from = Math.max(row === sel.start.row ? sel.start.x : 0, contentStartColumn(text));
      // The head cell is exclusive, so a drag that ends mid-character does not
      // take the character the cursor merely passed over.
      const to = row === sel.end.row ? sel.end.x : Infinity;
      let piece = to <= from ? "" : sliceColumns(text, from, to);
      // A code line wrapped onto the next row keeps the spaces it broke at:
      // they are part of the line, and the next row is joined on without a newline.
      const continues = row < sel.end.row && isWrapRow(this.rowText(row + 1));
      if (!continues) piece = piece.replace(/\s+$/, "");
      if (row > sel.start.row && isWrapRow(text) && out.length > 0) out[out.length - 1] += piece;
      else out.push(piece);
    }
    return out.join("\n");
  }

  /**
   * Puts `text` on the system clipboard by both routes available to a TUI — a
   * local helper binary and OSC 52 — because neither works everywhere. See
   * clipboard.ts for which covers what.
   */
  private copyToClipboard(text: string): void {
    if (Buffer.byteLength(text, "utf8") > MAX_CLIPBOARD_BYTES) return;
    copyViaHelper(text);
    this.terminal.write(wrapForTmux(osc52(text), process.env));
  }

  /**
   * Paints the selected span in reverse video. A row under the selection is
   * flattened to plain text first: its own `\x1b[0m` resets would otherwise end
   * the reverse-video run partway across. Colour returns when the selection does.
   */
  private applySelection(frame: string[]): string[] {
    const sel = this.orderedSelection();
    if (!sel) return frame;
    const origin = this.viewOrigin();
    const out = frame.slice();
    // Only the part of the selection that is on screen has anything to paint —
    // the rest of it has scrolled past, and is still part of the selection. The
    // frame's last row is the reserved status line, so content stops one short.
    const first = Math.max(sel.start.row, origin);
    const last = Math.min(sel.end.row, origin + out.length - 2);
    for (let index = first; index <= last; index++) {
      const y = index - origin;
      const row = out[y] ?? "";
      const from = Math.max(index === sel.start.row ? sel.start.x : 0, contentStartColumn(row));
      const to = index === sel.end.row ? sel.end.x : Infinity;
      if (to <= from) continue;
      const before = sliceColumns(row, 0, from);
      const selected = sliceColumns(row, from, to);
      if (selected === "") continue;
      const after = to === Infinity ? "" : sliceColumns(row, to);
      out[y] = `${before}\x1b[7m${selected}\x1b[27m${after}\x1b[0m`;
    }
    return out;
  }

  // Schedule one render per event-loop tick (~16 ms coalescing window).
  // An immediate render always wins over a still-pending throttled one.
  requestRender(fullClear = false): void {
    if (this.throttledTimer) { clearTimeout(this.throttledTimer); this.throttledTimer = null; }
    if (fullClear) this.previousFrame = [];
    if (this.renderPending) return;
    this.renderPending = true;
    this.renderRequestedAt = performance.now();
    setImmediate(() => { this.renderPending = false; this.doRender(); });
  }

  // Trailing-edge debounce for high-frequency streaming events (e.g. text/thinking
  // chunks): resets the timer on every call so a render fires `ms` after the last
  // one, rather than at a fixed rate. Call requestRender() directly to flush
  // immediately — it cancels any pending throttled timer, so the two never race.
  requestRenderThrottled(ms = 40): void {
    if (this.throttledTimer) clearTimeout(this.throttledTimer);
    this.throttledTimer = setTimeout(() => {
      this.throttledTimer = null;
      this.requestRender();
    }, ms);
  }

  // The last guard on committed rows: split each line on raw newlines and cut
  // every resulting row to the terminal width, so a committed row can never be
  // wider than the terminal or contain an embedded newline — either would
  // permanently desync every row rendered below it (see the "Rendering model"
  // note above). Well-formed entries are wrapped to the width before they are
  // committed and never reach the cut; clampedRows counts the rows that did.
  private clampForCommit(lines: string[]): string[] {
    const width = this.terminal.width;
    const out: string[] = [];
    for (const line of lines) {
      for (const part of line.split("\n")) {
        if (visibleWidth(part) > width) {
          this.clamped++;
          out.push(truncateToWidth(part, width));
        } else {
          out.push(part);
        }
      }
    }
    return out;
  }

  /** Rows clampForCommit has cut at the terminal edge since this TUI was made. */
  get clampedRows(): number {
    return this.clamped;
  }

  // Commit lines permanently into the screen history, above the live frame.
  // Safe to call before start() — writes directly to stdout in that case.
  commit(lines: string[]): void {
    if (lines.length === 0) return;

    const clamped = this.clampForCommit(lines);

    if (!this.running) {
      // Pre-start: raw mode not yet active; just print directly.
      this.terminal.write(clamped.join("\r\n") + "\r\n");
      return;
    }

    // Ensure each line resets ANSI styles to prevent bleed into the next row.
    const safeLines = clamped.map((l) =>
      l.includes("\x1b[") && !l.endsWith("\x1b[0m") && !l.endsWith("\x1b[m")
        ? l + "\x1b[0m"
        : l,
    );
    const beforeLength = this.history.length;
    this.history.push(...safeLines);
    this.history = trimHistory(this.history, MAX_HISTORY_ROWS);
    const dropped = beforeLength + safeLines.length - this.history.length;
    if (dropped > 0 && this.scrollTop !== null) {
      this.scrollTop = Math.max(0, this.scrollTop - dropped);
    }
    this.requestRender();
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────

  start(): void {
    this.running = true;
    this.layoutWidth = this.terminal.width;

    this.terminal.start(() => {
      if (!this.running) return;
      // A selection is anchored to rows that are about to be laid out again.
      if (this.selection) this.clearSelection();
      // Repaint every row now, at whatever size this is: the previous frame's
      // rows no longer match the screen's.
      this.previousFrame = [];
      this.requestRender();
      // History is laid out again only once the size stops changing.
      if (this.resizeTimer) clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => this.settleWidth(), RESIZE_SETTLE_MS);
      this.resizeTimer.unref?.();
    });

    this.terminal.addInputHandler((event) => {
      if (event.mouse) {
        if (this.handleMouse(event.mouse)) return { consume: true };
      } else if (this.selection) {
        // Selection is in screen coordinates, so anything that moves content
        // under it — a keystroke, a scroll — would leave it pointing at the
        // wrong text. Drop it and let the event through.
        this.clearSelection();
      }

      const kbResult = dispatchKeybinding(event);
      if (kbResult?.consume) {
        this.requestRender();
        return { consume: true };
      }
      // Try global listeners first.
      for (const listener of this.inputListeners) {
        const result = listener(event);
        if (result?.consume) {
          this.requestRender();
          return { consume: true };
        }
      }
      // Route to the focused component.
      if (this.focusedComponent) {
        const result = this.focusedComponent.handleInput(event);
        if (result?.consume) {
          // Always redraw after a consumed keystroke so typed text appears.
          this.requestRender();
          return { consume: true };
        }
      }
    });

    this.requestRender();
  }

  stop(): void {
    this.running = false;
    this.stopAutoScroll();
    if (this.resizeTimer) {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    this.terminal.stop();
  }

  /** The end of a burst of resize events: tells the owner if the width moved. */
  private settleWidth(): void {
    this.resizeTimer = null;
    if (!this.running) return;
    const width = this.terminal.width;
    if (width === this.layoutWidth) return;
    this.layoutWidth = width;
    this.onWidthChange?.(width);
  }

  // ── Renderer ─────────────────────────────────────────────────────────────────

  private doRender(): void {
    if (!this.running) return;
    const log = debugSinks().render;
    const startedAt = log ? performance.now() : 0;
    const width = this.terminal.width;

    const contentHeight = this.contentHeight;
    if (this.scrollTop !== null) {
      this.scrollTop = clampScrollTop(this.scrollTop, this.history.length, contentHeight);
    }

    // Collect lines from all children; clamp any overlong line silently.
    // Append \x1b[0m to any line that contains ANSI codes but doesn't already
    // end with a reset — prevents style bleed across lines in the terminal.
    // Scrolled back, no live row is on screen, so none is rendered; the last
    // live row count stands, for viewOrigin once the view returns.
    const live: string[] = [];
    this.rendering = true;
    if (this.scrollTop === null) {
      const spans: { child: Component; start: number; count: number }[] = [];
      for (const child of this.children) {
        const start = live.length;
        for (const line of child.render(width)) {
          let l = visibleWidth(line) > width ? truncateToWidth(line, width) : line;
          if (l.includes("\x1b[") && !l.endsWith("\x1b[0m") && !l.endsWith("\x1b[m")) {
            l += "\x1b[0m";
          }
          live.push(l);
        }
        spans.push({ child, start, count: live.length - start });
      }
      this.liveRowCount = live.length;
      // Unscrolled, composeFrame bottom-aligns live rows in contentHeight.
      this.liveLayout = { top: contentHeight - live.length, spans };
    } else {
      this.liveLayout = null;
    }
    this.rendering = false;
    const childrenDoneAt = log ? performance.now() : 0;
    const childrenMs = this.scrollTop === null ? childrenDoneAt - startedAt : null;

    // History rows keep the width they were committed at until their owner lays
    // them out again, so after narrowing one can be wider than the screen. Cut
    // here, on the screen row only: written whole, the terminal would wrap it
    // onto the row below and every row under it would be drawn a row too low.
    // The cut can take the row's closing reset with it, hence the new one.
    const composed = composeFrame(this.history, live, contentHeight, this.scrollTop).map((row) => {
      if (visibleWidth(row) <= width) return row;
      const cut = truncateToWidth(row, width);
      return cut.includes("\x1b[") ? cut + "\x1b[0m" : cut;
    });
    // The reserved bottom row. A notice outranks the scroll indicator: the
    // indicator is standing information, the notice is something that just
    // happened and is about to stop being true.
    const status =
      this.notice ??
      scrollIndicator(this.scrollTop, this.history.length, contentHeight, width) ??
      "";
    const frame = this.applySelection([...composed, status]);
    const prev = this.previousFrame;

    // Row count mismatch (first render, or a resize just discarded prev):
    // every row counts as changed.
    const rows = prev.length === frame.length
      ? computeDiff(prev, frame)
      : frame.map((_, i) => i);

    const patch = buildPatchSequence(rows, frame);
    const writeAt = log ? performance.now() : 0;
    if (rows.length > 0) {
      this.terminal.write(patch);
      this.previousFrame = frame;
    }
    // After the rows, so the image lands on the frame rather than under it. Every row was
    // rewritten when the counts differ, which may have written over the image's cells.
    const image = this.image;
    if (image && (!image.written || prev.length !== frame.length)) {
      const { row, col, draw } = image.placement;
      this.terminal.write(`\x1b[${row + 1};${col + 1}H${draw.join("")}`);
      image.written = true;
    }
    if (this.tmuxRefreshDue && rows.length > 0) {
      this.tmuxRefreshDue = false;
      this.refreshTmux();
    }
    if (log) {
      const doneAt = performance.now();
      log.line(formatFrameLine({
        waitMs: startedAt - this.renderRequestedAt,
        childrenMs,
        composeMs: writeAt - childrenDoneAt,
        writeMs: doneAt - writeAt,
        history: this.history.length,
        live: live.length,
        scrollTop: this.scrollTop,
        changed: rows.length,
        bytes: Buffer.byteLength(patch),
      }));
    }
  }
}
