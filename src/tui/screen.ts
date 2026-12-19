// Pure, unit-testable diff/compose logic for the full-screen renderer.
// No terminal I/O lives here — see terminal.ts / tui.ts for that.

import { padToWidth, truncateToWidth } from "./utils.js";

const BEGIN_SYNC = "\x1b[?2026h";
const END_SYNC = "\x1b[?2026l";

// Indices where two same-length row arrays differ, ascending.
export function computeDiff(prev: string[], next: string[]): number[] {
  const diff: number[] = [];
  for (let i = 0; i < next.length; i++) {
    if (prev[i] !== next[i]) diff.push(i);
  }
  return diff;
}

// Compose the full screen: committed history followed by the live frame,
// tail-clamped to `height` rows and blank-padded at the top when short.
// When `scrollTop` is a number, the view is scrolled back into `history`
// alone (live rows are not shown) and short results are padded at the
// bottom instead of the top.
export function composeFrame(
  history: string[],
  live: string[],
  height: number,
  scrollTop?: number | null,
): string[] {
  if (scrollTop == null) {
    // Only the rows shown are read: history runs to thousands of rows, and this
    // runs every frame.
    const liveShown = Math.min(live.length, height);
    const tail = live.slice(live.length - liveShown);
    const fromHistory = Math.min(history.length, height - liveShown);
    const rows = fromHistory > 0 ? [...history.slice(history.length - fromHistory), ...tail] : tail;
    if (rows.length < height) {
      return [...new Array(height - rows.length).fill(""), ...rows];
    }
    return rows;
  }

  const clamped = clampScrollTop(scrollTop, history.length, height);
  const window = history.slice(clamped, clamped + height);
  if (window.length < height) {
    return [...window, ...new Array(height - window.length).fill("")];
  }
  return window;
}

/** Rows one wheel tick scrolls when ticks come close together. */
export const WHEEL_FAST_LINES = 3;

/**
 * Ticks further apart than this are a slow scroll. A wheel spun fast sends a
 * tick every 10-30 ms; turned a notch at a time, or a trackpad dragged slowly,
 * the ticks are 100 ms or more apart.
 */
export const WHEEL_SPARSE_MS = 80;

/**
 * Rows to scroll for a wheel tick that came `gapMs` after the previous tick in
 * the same direction, or null for the first tick of a scroll: one row at a
 * time when scrolling slowly, so the text can be followed, and
 * WHEEL_FAST_LINES once the wheel spins.
 */
export function wheelStep(gapMs: number | null): number {
  return gapMs !== null && gapMs < WHEEL_SPARSE_MS ? WHEEL_FAST_LINES : 1;
}

// Cap on retained history rows; oldest rows are dropped once a commit would
// push `history` past this bound.
export const MAX_HISTORY_ROWS = 5000;

// Return the last `maxRows` entries of `history`, order preserved, or the
// input unchanged when it is already within bounds.
export function trimHistory(history: string[], maxRows: number): string[] {
  if (history.length > maxRows) return history.slice(history.length - maxRows);
  return history;
}

// Clamp a scroll position into the valid range for the given history length
// and viewport height.
export function clampScrollTop(scrollTop: number, historyLength: number, height: number): number {
  const max = Math.max(0, historyLength - height);
  return Math.min(Math.max(scrollTop, 0), max);
}

// Page up one page. `null` means "following the live view" — anchor at the
// bottom of history first, then move up one page.
export function scrollPageUp(
  scrollTop: number | null,
  historyLength: number,
  height: number,
  pageSize: number,
): number {
  const anchor = scrollTop === null ? Math.max(0, historyLength - height) : scrollTop;
  return clampScrollTop(anchor - pageSize, historyLength, height);
}

// Page down one page. Returns `null` (live-following mode) once the result
// would reach or pass the bottom of history; `null` stays `null`.
export function scrollPageDown(
  scrollTop: number | null,
  historyLength: number,
  height: number,
  pageSize: number,
): number | null {
  if (scrollTop === null) return null;
  const bottom = Math.max(0, historyLength - height);
  const next = scrollTop + pageSize;
  if (next >= bottom) return null;
  return clampScrollTop(next, historyLength, height);
}

// Replace the last row of `frame` with a status line naming how many
// committed rows are hidden below the current scrollback window, when
// scrolled back. No-op (returns `frame` unchanged) when `scrollTop` is null.
/**
 * What the reserved status row says while scrolled back, or null when the view
 * is live. Its own row rather than an overwrite of the last content row, so
 * nothing is hidden in order to say what is hidden.
 */
export function scrollIndicator(
  scrollTop: number | null,
  historyLength: number,
  contentHeight: number,
  width: number,
): string | null {
  if (scrollTop === null) return null;
  const hidden = Math.max(0, historyLength - (scrollTop + contentHeight));
  const message = `-- ${hidden} line${hidden === 1 ? "" : "s"} hidden below -- Page Down to return to live --`;
  return padToWidth(truncateToWidth(message, width), width);
}

// Build the minimal escape sequence that rewrites only the given row indices,
// wrapped once in a terminal synchronized-update block.
export function buildPatchSequence(rows: number[], next: string[]): string {
  if (rows.length === 0) return "";
  const parts: string[] = [BEGIN_SYNC];
  for (const row of rows) {
    parts.push(`\x1b[${row + 1};1H`);
    parts.push("\x1b[2K");
    parts.push(next[row]);
  }
  parts.push(END_SYNC);
  return parts.join("");
}

/**
 * Where row `row` of one layout of a list of blocks lands in another layout of
 * the same blocks — the same content, laid out at a different width, say.
 * `oldStarts`/`newStarts` hold the first row of each block, ascending, one per
 * block in both; `oldTotal`/`newTotal` are the row counts. A row keeps its
 * block, and its offset into the block scales with the block's length, so the
 * first row of a block maps to the first row of that block exactly. Rows
 * before the first block map to 0, rows at or past the end to `newTotal`.
 */
export function mapRowBetweenLayouts(
  oldStarts: number[],
  oldTotal: number,
  newStarts: number[],
  newTotal: number,
  row: number,
): number {
  if (oldStarts.length === 0) return Math.min(row, newTotal);
  if (row < oldStarts[0]) return 0;
  if (row >= oldTotal) return newTotal;
  let b = 0;
  while (b + 1 < oldStarts.length && oldStarts[b + 1] <= row) b++;
  const offset = row - oldStarts[b];
  const oldLen = (oldStarts[b + 1] ?? oldTotal) - oldStarts[b];
  const newLen = (newStarts[b + 1] ?? newTotal) - newStarts[b];
  const scaled = oldLen === 0 ? 0 : Math.floor((offset * newLen) / oldLen);
  return newStarts[b] + Math.min(Math.max(newLen - 1, 0), scaled);
}
