import type { Focusable } from "../tui.js";
import type { KeyEvent } from "../keys.js";
import { cellWidth, truncateToWidth, visibleWidth, wrapRanges } from "../utils.js";

/** One drawn row of an input's value: code-unit offsets, `end` exclusive, never covering a `\n`. */
export interface InputRow {
  start: number;
  end: number;
}

/** Cells a code point of the value is drawn in. A tab is drawn as one space. */
function inputCells(ch: string): number {
  return ch === "\t" ? 1 : cellWidth(ch);
}

/**
 * Cuts `value` into rows of at most `cols` cells, each line (the text between
 * `\n`s) on rows of its own. This is the one place the input's rows are
 * decided: render, clickAt and Up/Down all read it.
 *
 * Each line breaks where wrapRanges says, the same as every other text in the
 * TUI: between words, the space a row broke at ending the upper row, and a word
 * wider than `cols` cut where it can after `/`, `-`, `_` or `.`. A tab is one
 * cell and no break. An empty line is one empty row, and a line whose last row
 * is full (its trailing spaces counted) is followed by an empty row — where
 * the cursor sits at its end. `cols = Infinity` gives one row per line.
 *
 * The layout depends on nothing but the value, so the rows never move as the
 * cursor does.
 */
export function layoutRows(value: string, cols: number): InputRow[] {
  const width = cols >= 1 ? cols : 1;
  const rows: InputRow[] = [];
  let lineStart = 0;
  for (const line of value.split("\n")) {
    const lineEnd = lineStart + line.length;
    const ranges = wrapRanges(line, width, inputCells);
    for (const { start, end } of ranges) rows.push({ start: lineStart + start, end: lineStart + end });
    let cells = 0;
    for (const ch of line.slice(ranges[ranges.length - 1].start)) cells += inputCells(ch);
    if (cells >= width) rows.push({ start: lineEnd, end: lineEnd });
    lineStart = lineEnd + 1;
  }
  return rows;
}

/** The row holding offset `offset`: row starts strictly increase, so it is the last one starting at or before it. */
function rowIndexAt(rows: InputRow[], offset: number): number {
  let index = 0;
  while (index + 1 < rows.length && rows[index + 1].start <= offset) index++;
  return index;
}

/** One drawn piece of a row: a code point, or the cursor block in front of `offset`. */
interface Piece { offset: number; text: string; cells: number; block?: true }

function isWhitespace(ch: string): boolean {
  return /\s/.test(ch);
}

// CSI, then OSC (BEL- or ST-terminated), then any other ESC + one character.
const PASTED_ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[^\n]?/g;
const PASTED_CONTROLS = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** Earlier values Up can bring back, newest first. Asked once each time a recall starts. */
export type InputHistorySource = () => readonly string[];

/** Undo steps kept; the oldest is dropped past it. */
export const UNDO_LIMIT = 100;
/** Thrown-away drafts kept for Up on the empty prompt. */
export const CLEARED_DRAFTS_LIMIT = 10;

interface Snapshot {
  value: string;
  cursor: number;
}

// The edit an undo step is still collecting. Only typing and runs of the same
// deletion key ever join one; `end` is where the last typed character ended,
// so typing elsewhere starts a new step.
type OpenGroup =
  | { kind: "typing"; end: number; afterSpace: boolean }
  | { kind: "backspace" }
  | { kind: "delete" };

export class Input implements Focusable {
  focused = false;
  private value = "";
  private cursor = 0; // code-unit offset into value, always on a code-point boundary
  // Dim text drawn after the cursor while it sits at the end; any change to the value removes it.
  private ghost = "";
  private readonly multiline: boolean;
  // What the last render drew with, so Up/Down and a click move through the
  // rows on screen: the text columns, the prefix's cells, whether it drew the
  // `█`, and how many rows it returned. Null until the first render.
  private drawn: { textCols: number; prefixCols: number; focused: boolean; shown: number } | null = null;
  // Column a run of Up/Down presses started from; null outside such a run.
  private goalCol: number | null = null;
  // First row shown when the rows outnumber `maxRows`.
  private scrollRow = 0;

  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private group: OpenGroup | null = null;
  private drafts: string[] = [];
  private historySource: InputHistorySource | null = null;
  // A recall: what `recallSnapshot()` gave when it started, the entry shown
  // (-1 outside a recall), and the value and cursor it started from.
  private recallEntries: readonly string[] = [];
  private recallIndex = -1;
  private recallDraft: Snapshot | null = null;

  onSubmit?: (value: string) => void;
  onChange?: (value: string) => void;

  /**
   * With `multiline: false` a paste's line breaks and tabs become spaces,
   * every Enter submits, and Ctrl+J is left to the caller.
   */
  constructor(opts: { multiline?: boolean } = {}) {
    this.multiline = opts.multiline ?? true;
  }

  /**
   * One string per row. One text column per row is kept for the `█`, so no
   * row is wider than `width`, wide characters included. When the value has
   * more rows than `maxRows`, a window of `maxRows` rows that always holds the
   * cursor is shown, with a dim `↑`/`↓` (or `↕`) in the prefix column where
   * rows are hidden.
   */
  render(width: number, prefix = "  › ", maxRows = Infinity): string[] {
    const prefixCols = visibleWidth(prefix);
    const textCols   = Math.max(1, width - prefixCols - 1);
    const cont       = " ".repeat(prefixCols); // continuation indent

    const rows = layoutRows(this.value, textCols);
    const cursorRow = rowIndexAt(rows, this.cursor);
    const shown = Math.min(rows.length, Math.max(1, Math.floor(maxRows)));

    let top = Math.max(0, Math.min(this.scrollRow, rows.length - shown));
    if (cursorRow < top) top = cursorRow;
    if (cursorRow >= top + shown) top = cursorRow - shown + 1;
    this.scrollRow = top;
    this.drawn = { textCols, prefixCols, focused: this.focused, shown };
    const hiddenAbove = top > 0;
    const hiddenBelow = top + shown < rows.length;

    const lines: string[] = [];
    for (let i = top; i < top + shown; i++) {
      const withCursor = this.focused && i === cursorRow;
      const pieces = this.pieces(rows[i], withCursor, textCols);
      let text = pieces.map((p) => p.text).join("");
      if (withCursor && this.ghost && this.cursor === this.value.length) {
        const cells = pieces.reduce((n, p) => (p.block ? n : n + p.cells), 0);
        const left = textCols - cells;
        if (left > 0) text += `\x1b[2m${truncateToWidth(this.ghost, left)}\x1b[0m`;
      }
      let marker = "";
      if (prefixCols >= 2) {
        const up = i === top && hiddenAbove;
        const down = i === top + shown - 1 && hiddenBelow;
        if (up || down) marker = up && down ? "↕" : up ? "↑" : "↓";
      }
      const rowPrefix = marker
        ? " ".repeat(prefixCols - 2) + `\x1b[2m${marker}\x1b[0m `
        : i === 0 ? prefix : cont;
      lines.push(rowPrefix + text);
    }
    return lines;
  }

  /**
   * Puts the cursor on the character drawn at column `x` (prefix included) of
   * row `row` of the last render. A click on the prefix, or on a `↑`/`↓`
   * marker in it, goes to the row's start; past the row's text it goes to the
   * row's end, or before its last character when the row wraps on into the
   * next. Returns false, and changes nothing, before the first render or for a
   * row that was not drawn.
   */
  clickAt(row: number, x: number): boolean {
    const drawn = this.drawn;
    if (!drawn || !Number.isInteger(row) || row < 0 || row >= drawn.shown) return false;
    const rows = layoutRows(this.value, drawn.textCols);
    const index = this.scrollRow + row;
    if (index >= rows.length) return false;
    const r = rows[index];
    this.goalCol = null;
    this.group = null;
    if (x < drawn.prefixCols) {
      this.cursor = r.start;
      return true;
    }
    let col = drawn.prefixCols;
    let lastVisible: number | null = null;
    const withCursor = drawn.focused && rowIndexAt(rows, this.cursor) === index;
    for (const p of this.pieces(r, withCursor, drawn.textCols)) {
      if (x < col + p.cells) {
        this.cursor = p.offset;
        return true;
      }
      col += p.cells;
      if (p.cells > 0 && !p.block) lastVisible = p.offset;
    }
    // "After" the last character of a row that wraps on is drawn at the start
    // of the next row, so the nearest place on this row is before it.
    const wraps = index + 1 < rows.length && rows[index + 1].start === r.end && r.end > r.start;
    this.cursor = wraps && lastVisible !== null ? lastVisible : r.end;
    return true;
  }

  handleInput(event: KeyEvent): { consume: boolean } | void {
    const { key, ctrl, alt, shift } = event;
    const sup = event.super ?? false;
    const letter = key.toLowerCase();

    const verticalMove = (key === "up" || key === "down") && !ctrl && !alt;
    if (!verticalMove) this.goalCol = null;

    // Ctrl+_ arrives as Ctrl+Shift+- under the kitty protocol.
    if (
      (ctrl && !shift && letter === "z") ||
      (ctrl && key === "_") ||
      (ctrl && shift && key === "-") ||
      (sup && !shift && letter === "z")
    ) {
      this.undo();
      return { consume: true };
    }
    if ((ctrl && letter === "y") || (ctrl && shift && letter === "z") || (sup && shift && letter === "z")) {
      this.redo();
      return { consume: true };
    }
    if (key === "enter") {
      if (this.multiline && (event.shift || alt)) this.insert("\n");
      else this.onSubmit?.(this.value);
      return { consume: true };
    }
    if (ctrl && !alt && key === "j") {
      if (!this.multiline) return;
      this.insert("\n");
      return { consume: true };
    }
    if (key === "paste") {
      this.insert(this.cleanPaste(event.raw), true);
      return { consume: true };
    }
    if (verticalMove) {
      const dir = key === "up" ? -1 : 1;
      return this.moveRow(dir) ?? this.recallStep(dir);
    }
    if (key === "backspace") {
      this.deleteBack();
      return { consume: true };
    }
    if (key === "delete") {
      this.deleteForward();
      return { consume: true };
    }
    if (((key === "left" || key === "right") && (ctrl || alt)) || (alt && !ctrl && (key === "b" || key === "f"))) {
      this.placeCursor(key === "left" || key === "b" ? this.previousWordStart() : this.nextWordEnd());
      return { consume: true };
    }
    if (key === "left") {
      this.moveCursor(-1);
      return { consume: true };
    }
    if (key === "right") {
      this.moveCursor(1);
      return { consume: true };
    }
    if (key === "home" || (ctrl && key === "a")) {
      this.placeCursor(this.cursor === 0 ? 0 : this.value.lastIndexOf("\n", this.cursor - 1) + 1);
      return { consume: true };
    }
    if (key === "end" || (ctrl && key === "e")) {
      const nl = this.value.indexOf("\n", this.cursor);
      this.placeCursor(nl < 0 ? this.value.length : nl);
      return { consume: true };
    }
    if (ctrl && key === "u") {
      if (this.cursor > 0) {
        this.record();
        this.apply(this.value.slice(this.cursor), 0);
      }
      return { consume: true };
    }
    if (ctrl && key === "k") {
      if (this.cursor < this.value.length) {
        this.record();
        this.apply(this.value.slice(0, this.cursor), this.cursor);
      }
      return { consume: true };
    }
    // Printable text. No control byte is ever typed: that excludes every
    // escape-derived sequence (arrows, wheel reports, unmatched CSI/SS3, a
    // Super chord's kitty report, bare escape) as well as stray bytes such as
    // 0x00 and 0x1c-0x1e.
    if (!ctrl && !alt && !sup && event.raw.length > 0 && !/[\x00-\x1f]/.test(event.raw)) {
      this.insert(event.raw);
      return { consume: true };
    }
  }

  /** Puts back the state before the last edit. False when there is nothing to undo. */
  undo(): boolean {
    const previous = this.undoStack.pop();
    if (!previous) return false;
    this.redoStack.push(this.snapshot());
    this.restore(previous);
    return true;
  }

  /** Reapplies the edit the last undo took back. False when there is nothing to redo. */
  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.pushUndo(this.snapshot());
    this.restore(next);
    return true;
  }

  /**
   * Throws the value away as one undo step, keeping it as a cleared draft that
   * Up on the empty prompt shows again.
   */
  discard(): void {
    if (this.value.length > 0) {
      this.record();
      this.keepDraft(this.value);
    }
    this.group = null;
    this.endRecall();
    this.apply("", 0);
  }

  /** Cleared drafts, newest first. */
  clearedDrafts(): readonly string[] {
    return this.drafts;
  }

  /**
   * Moves one row at the goal column. The first row's Up and the last row's
   * Down are not consumed and change nothing, so the recall, or a caller,
   * can have them.
   */
  private moveRow(dir: -1 | 1): { consume: boolean } | void {
    const rows = layoutRows(this.value, this.drawn?.textCols ?? Infinity);
    const from = rowIndexAt(rows, this.cursor);
    const to = from + dir;
    if (to < 0 || to >= rows.length) return;
    if (this.goalCol === null) this.goalCol = this.cursor - rows[from].start;
    const row = rows[to];
    const length = row.end - row.start;
    // A row that wraps into the next has no position after its last
    // character: that offset is the next row's first column.
    const wraps = to + 1 < rows.length && rows[to + 1].start === row.end;
    let offset = row.start + Math.min(this.goalCol, wraps ? length - 1 : length);
    if (offset > row.start && isLowSurrogate(this.value, offset) && isHighSurrogate(this.value, offset - 1)) offset--;
    this.placeCursor(offset);
    return { consume: true };
  }

  private previousWordStart(): number {
    let i = this.cursor;
    while (i > 0 && isWhitespace(this.value[i - 1])) i--;
    while (i > 0 && !isWhitespace(this.value[i - 1])) i--;
    return i;
  }

  private nextWordEnd(): number {
    let i = this.cursor;
    while (i < this.value.length && isWhitespace(this.value[i])) i++;
    while (i < this.value.length && !isWhitespace(this.value[i])) i++;
    return i;
  }

  private cleanPaste(raw: string): string {
    const text = raw
      .replace(/\r\n?/g, "\n")
      .replace(PASTED_ESCAPES, "")
      .replace(PASTED_CONTROLS, "");
    return this.multiline ? text : text.replace(/[\n\t]/g, " ");
  }

  /**
   * Inserts `text` at the cursor; empty text changes nothing. One typed
   * character may join the open undo step; `alone` (a paste) never does.
   */
  private insert(text: string, alone = false): void {
    if (text.length === 0) return;
    const at = this.cursor;
    const single = !alone && [...text].length === 1;
    const space = /^\s$/u.test(text);
    const open = this.group;
    // A word undoes as one step: typing joins until a non-space follows a space.
    const joins = single && open?.kind === "typing" && open.end === at && !(open.afterSpace && !space);
    this.record(joins);
    this.apply(this.value.slice(0, at) + text + this.value.slice(at), at + text.length);
    this.group = single ? { kind: "typing", end: this.cursor, afterSpace: space } : null;
  }

  private chars(): string[] {
    return [...this.value];
  }

  private charIndexAtCursor(): number {
    const chars = this.chars();
    let pos = 0;
    let idx = 0;
    while (pos < this.cursor && idx < chars.length) {
      pos += chars[idx].length;
      idx++;
    }
    return idx;
  }

  private deleteBack(): void {
    const chars = this.chars();
    const idx = this.charIndexAtCursor();
    if (idx > 0) {
      this.record(this.group?.kind === "backspace");
      chars.splice(idx - 1, 1);
      this.apply(chars.join(""), chars.slice(0, idx - 1).join("").length);
      this.group = { kind: "backspace" };
    }
  }

  private deleteForward(): void {
    const chars = this.chars();
    const idx = this.charIndexAtCursor();
    if (idx < chars.length) {
      this.record(this.group?.kind === "delete");
      chars.splice(idx, 1);
      this.apply(chars.join(""), this.cursor);
      this.group = { kind: "delete" };
    }
  }

  private moveCursor(dir: -1 | 1): void {
    const chars = this.chars();
    const idx = this.charIndexAtCursor();
    const newIdx = Math.max(0, Math.min(chars.length, idx + dir));
    this.placeCursor(chars.slice(0, newIdx).join("").length);
  }

  // A cursor move ends the open undo group but keeps a recall going.
  private placeCursor(cursor: number): void {
    this.cursor = cursor;
    this.group = null;
  }

  private snapshot(): Snapshot {
    return { value: this.value, cursor: this.cursor };
  }

  private pushUndo(state: Snapshot): void {
    this.undoStack.push(state);
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
  }

  /**
   * Called before a change: saves the state it replaces unless the change joins
   * the open group, drops what could have been redone, and ends a recall.
   */
  private record(joins = false): void {
    if (!joins) this.pushUndo(this.snapshot());
    this.redoStack.length = 0;
    this.group = null;
    this.endRecall();
  }

  private restore(state: Snapshot): void {
    this.group = null;
    this.endRecall();
    this.apply(state.value, state.cursor);
  }

  /** Sets value and cursor, removes the ghost, ends an Up/Down run and reports the value. */
  private apply(value: string, cursor: number): void {
    this.value = value;
    this.cursor = cursor;
    this.ghost = "";
    this.goalCol = null;
    this.onChange?.(value);
  }

  private keepDraft(text: string): void {
    if (!/\S/.test(text)) return;
    const existing = this.drafts.indexOf(text);
    if (existing >= 0) this.drafts.splice(existing, 1);
    this.drafts.unshift(text);
    if (this.drafts.length > CLEARED_DRAFTS_LIMIT) this.drafts.length = CLEARED_DRAFTS_LIMIT;
  }

  /** Where to set the history Up and Down walk, newest first; null stops offering one. */
  setHistorySource(source: InputHistorySource | null): void {
    this.historySource = source;
  }

  /** True while Up/Down are walking the history, until the value is changed. */
  get recalling(): boolean {
    return this.recallIndex >= 0;
  }

  /**
   * An Up or Down the rows left over. Up starts a recall, recording the value
   * it replaces as one undo step, or shows an older entry (at the oldest it is
   * consumed and changes nothing); Down shows a newer one, and past the newest
   * puts back the value and cursor the recall started from. Nothing to recall,
   * and Down outside a recall, are not consumed.
   */
  private recallStep(dir: -1 | 1): { consume: boolean } | void {
    if (this.recallIndex < 0) {
      if (dir === 1) return;
      const entries = this.recallSnapshot();
      if (entries.length === 0) return;
      this.record();
      this.recallEntries = entries;
      this.recallDraft = this.snapshot();
      this.showRecalled(0);
      return { consume: true };
    }
    if (dir === -1) {
      if (this.recallIndex + 1 < this.recallEntries.length) this.showRecalled(this.recallIndex + 1);
      return { consume: true };
    }
    if (this.recallIndex > 0) {
      this.showRecalled(this.recallIndex - 1);
      return { consume: true };
    }
    const draft = this.recallDraft!;
    this.endRecall();
    // Back where the recall started, so the step it recorded would undo nothing.
    const top = this.undoStack[this.undoStack.length - 1];
    if (top && top.value === draft.value && top.cursor === draft.cursor) this.undoStack.pop();
    this.group = null;
    this.apply(draft.value, draft.cursor);
    return { consume: true };
  }

  /**
   * What one recall walks, newest first; taken once when it starts. Cleared
   * drafts are offered only from the empty prompt, ahead of the sent prompts.
   */
  private recallSnapshot(): readonly string[] {
    const history = this.historySource?.() ?? [];
    return this.value.length === 0 ? [...this.drafts, ...history] : history;
  }

  /** Shows entry `index` of the recall, cursor at its end, and keeps the recall going. */
  private showRecalled(index: number): void {
    const text = this.recallEntries[index];
    this.recallIndex = index;
    this.group = null;
    this.apply(text, text.length);
  }

  private endRecall(): void {
    this.recallIndex = -1;
    this.recallEntries = [];
    this.recallDraft = null;
  }

  /**
   * The pieces `row` is drawn from: one per code point, plus the cursor block
   * in front of the cursor (or at the row's end) when `withCursor`. Render
   * joins their text and clickAt walks their cells, which keeps the two equal.
   * They never take more than `textCols + 1` cells: the spaces a row broke at
   * may run past its width, and the rightmost of them are left out until the
   * row fits, so the cursor on one shows in the row's last column.
   */
  private pieces(row: InputRow, withCursor: boolean, textCols: number): Piece[] {
    const pieces: Piece[] = [];
    const block = (offset: number) => pieces.push({ offset, text: "█", cells: 1, block: true });
    let i = row.start;
    while (i < row.end) {
      const ch = String.fromCodePoint(this.value.codePointAt(i)!);
      if (withCursor && i === this.cursor) block(i);
      pieces.push({ offset: i, text: ch === "\t" ? " " : ch, cells: inputCells(ch) });
      i += ch.length;
    }
    if (withCursor && this.cursor === row.end) block(row.end);

    let over = pieces.reduce((n, p) => n + p.cells, 0) - (textCols + 1);
    for (let k = pieces.length - 1; over > 0 && k >= 0; k--) {
      const p = pieces[k];
      if (p.block) continue;
      if (this.value[p.offset] !== " ") break;
      pieces.splice(k, 1);
      over -= p.cells;
    }
    return pieces;
  }

  getValue(): string { return this.value; }

  /** Replaces the value as one undo step, puts the cursor at its end, removes any ghost text and ends a recall. */
  setValue(value: string): void {
    if (value !== this.value) this.record();
    this.group = null;
    this.endRecall();
    this.apply(value, value.length);
  }

  /** Dim text shown after the cursor while it is at the end of the value. */
  setGhost(text?: string): void {
    this.ghost = text ?? "";
  }

  /**
   * Empties the input after its value was sent. Unlike discard() it leaves
   * nothing to undo or recall: the sent text is not a lost draft.
   */
  clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.group = null;
    this.endRecall();
    this.apply("", 0);
  }
}

function isHighSurrogate(s: string, i: number): boolean {
  const c = s.charCodeAt(i);
  return c >= 0xd800 && c <= 0xdbff;
}

function isLowSurrogate(s: string, i: number): boolean {
  const c = s.charCodeAt(i);
  return c >= 0xdc00 && c <= 0xdfff;
}
