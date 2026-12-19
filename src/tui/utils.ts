// Strip ANSI escape sequences from a string to measure raw character content.
const ANSI_RE = /\x1b(?:\[[0-9;]*[A-Za-z]|\][^\x07]*\x07|[()][AB012]|[^[\]])/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

// Column-width of a Unicode character. Handles full-width CJK + emoji.
// We skip the optional `get-east-asian-width` npm package and use a
// built-in approximation based on Unicode ranges, which is correct for
// the vast majority of terminal output.
function charWidth(cp: number): number {
  // Null / control
  if (cp === 0 || cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Full-width and wide ranges (CJK, Hangul, fullwidth Latin, emoji block, etc.)
  if (
    (cp >= 0x1100  && cp <= 0x115f)  || // Hangul Jamo
    cp === 0x2329 || cp === 0x232a  ||
    (cp >= 0x2e80  && cp <= 0x3247 && cp !== 0x303f) ||
    (cp >= 0x3250  && cp <= 0x4dbf) ||
    (cp >= 0x4e00  && cp <= 0xa4c6) ||
    (cp >= 0xa960  && cp <= 0xa97c) ||
    (cp >= 0xac00  && cp <= 0xd7a3) ||
    (cp >= 0xf900  && cp <= 0xfaff) ||
    (cp >= 0xfe10  && cp <= 0xfe19) ||
    (cp >= 0xfe30  && cp <= 0xfe6b) ||
    (cp >= 0xff01  && cp <= 0xff60) ||
    (cp >= 0xffe0  && cp <= 0xffe6) ||
    (cp >= 0x1b000 && cp <= 0x1b001)||
    (cp >= 0x1f004 && cp <= 0x1f0cf)||
    (cp >= 0x1f18e && cp <= 0x1f251)||
    (cp >= 0x1f300 && cp <= 0x1f6ff)||
    (cp >= 0x1f900 && cp <= 0x1f9ff)||
    (cp >= 0x20000 && cp <= 0x2fffd)||
    (cp >= 0x30000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

/**
 * Cells one code point takes: 0 for combining marks, zero-width characters and
 * controls, 2 for wide ones, 1 otherwise. Each code point of a grapheme cluster
 * (a ZWJ emoji sequence, a VS16 presentation) is measured on its own.
 */
export function cellWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) || // combining diacritics
    (cp >= 0x200b && cp <= 0x200d) || // zero-width spaces
    cp === 0xfeff                      // BOM / zero-width no-break
  ) return 0;
  return charWidth(cp);
}

export function visibleWidth(s: string): number {
  let w = 0;
  for (const ch of stripAnsi(s)) w += cellWidth(ch);
  return w;
}

// Truncate `s` so its visible column-width ≤ `maxWidth`, preserving ANSI codes.
// When the string fits within maxWidth, trailing ANSI sequences (e.g. \x1b[0m
// resets) are always included so callers don't need to worry about style bleed.
export function truncateToWidth(s: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  const plain = stripAnsi(s);
  let w = 0;
  let plainPos = 0;
  let truncated = false;

  // Walk the original string character by character, skipping ANSI escapes.
  let i = 0;
  while (i < s.length) {
    // Check for ANSI escape starting at i
    const escMatch = ANSI_RE.exec(s.slice(i));
    if (escMatch && escMatch.index === 0) {
      i += escMatch[0].length;
      ANSI_RE.lastIndex = 0;
      continue;
    }
    ANSI_RE.lastIndex = 0;

    // Count the next plaintext character
    const ch = plain[plainPos];
    if (ch === undefined) break;
    const cp = ch.codePointAt(0) ?? 0;
    const cw = charWidth(cp);
    if (w + cw > maxWidth) { truncated = true; break; }
    w += cw;
    i += ch.length;
    plainPos++;
  }

  // When the entire string fits (no truncation), include any trailing ANSI
  // sequences so that style resets are not silently dropped.
  if (!truncated) {
    while (i < s.length) {
      ANSI_RE.lastIndex = 0;
      const m = ANSI_RE.exec(s.slice(i));
      if (m && m.index === 0) { i += m[0].length; }
      else break;
    }
    ANSI_RE.lastIndex = 0;
  }

  return s.slice(0, i);
}

/** One row of a wrapped line: code-unit offsets into it, `end` exclusive. */
export interface WrapRange {
  start: number;
  end: number;
}

// A word wider than the row breaks after one of these where it can.
const WORD_BREAK_AFTER = new Set(["/", "-", "_", "."]);

/**
 * Where `line` (no `\n`) breaks into rows of at most `width` cells, `cells`
 * measuring each code point. This is the one place a row break is decided.
 *
 * The line is cut into units: a word (a run of non-spaces) and the spaces
 * after it; the first unit also takes the spaces leading the line. Units fill
 * rows greedily: one joins the row when the row is empty or its word still
 * fits after everything already on the row. The spaces a row broke at stay at
 * the end of the upper row and may run past `width`; no row starts with one.
 * A word wider than `width` starts a row of its own and is cut into pieces,
 * each the longest prefix that fits and ends after a `/`, `-`, `_` or `.`, or
 * failing that the longest prefix that fits (at least one code point); its
 * last piece stays open for the next units.
 *
 * The ranges cover the line contiguously, on code-point boundaries; the empty
 * line gives one empty range. `width < 1` counts as 1.
 */
export function wrapRanges(line: string, width: number, cells: (ch: string) => number = cellWidth): WrapRange[] {
  const w = width >= 1 ? width : 1;
  // Code points: offs[k] is where the k-th starts, offs[n] the line's end.
  const offs: number[] = [];
  const cw: number[] = [];
  const space: boolean[] = [];
  for (let i = 0; i < line.length; ) {
    const ch = String.fromCodePoint(line.codePointAt(i)!);
    offs.push(i);
    cw.push(cells(ch));
    space.push(ch === " ");
    i += ch.length;
  }
  const n = cw.length;
  offs.push(line.length);
  const sum = (from: number, to: number): number => {
    let total = 0;
    for (let k = from; k < to; k++) total += cw[k];
    return total;
  };

  const rows: WrapRange[] = [];
  let rowStart = 0;
  let rowCells = 0;
  const breakAt = (k: number): void => {
    rows.push({ start: offs[rowStart], end: offs[k] });
    rowStart = k;
    rowCells = 0;
  };

  let k = 0;
  while (k < n) {
    const unitStart = k;
    if (k === 0) while (k < n && space[k]) k++;
    const wordStart = k;
    while (k < n && !space[k]) k++;
    // A line of nothing but spaces is one unit with no word.
    const contentEnd = k === wordStart ? unitStart : k;
    while (k < n && space[k]) k++;
    const unitEnd = k;
    const contentCells = sum(unitStart, contentEnd);

    if (contentCells <= w) {
      // A unit of zero-width code points never starts a row on its own.
      if (rowStart !== unitStart && contentCells > 0 && rowCells + contentCells > w) breakAt(unitStart);
      rowCells += sum(unitStart, unitEnd);
      continue;
    }

    if (rowStart !== unitStart) breakAt(unitStart);
    let pos = unitStart;
    while (sum(pos, contentEnd) > w) {
      let acc = 0;
      let fit = pos;
      let punct = -1;
      while (fit < contentEnd && acc + cw[fit] <= w) {
        acc += cw[fit];
        fit++;
        if (fit - 1 > pos && WORD_BREAK_AFTER.has(line.slice(offs[fit - 1], offs[fit]))) punct = fit;
      }
      let end = punct > 0 ? punct : Math.max(fit, pos + 1);
      // A zero-width code point (a combining mark) stays with the one before it.
      while (end < contentEnd && cw[end] === 0) end++;
      breakAt(end);
      pos = end;
    }
    rowCells = sum(pos, unitEnd);
  }
  rows.push({ start: offs[rowStart], end: line.length });
  return rows;
}

const SGR_RE = /^\x1b\[([0-9;]*)m$/;

/**
 * Word-wraps `text` to `maxWidth` columns, each `\n` starting a new row. A line
 * that fits comes back unchanged. A longer one breaks where wrapRanges says:
 * escape sequences stay where they were (one at a break opens the lower row),
 * the spaces a row broke at are dropped, and each continuation row first
 * re-emits every SGR sequence seen earlier in the line since its last full
 * reset, so bold, colour and the rest carry over; a row that ends with any of
 * them still open is closed with `\x1b[0m`. No row is wider than `maxWidth`,
 * except one holding a single code point that is.
 */
export function wrapTextWithAnsi(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [""];
  const lines: string[] = [];
  for (const hardLine of text.split("\n")) {
    if (visibleWidth(hardLine) <= maxWidth) lines.push(hardLine);
    else lines.push(...styledRows(hardLine, maxWidth));
  }
  return lines;
}

/** The rows of one over-wide hard line, cut where wrapRanges says on its visible text. */
function styledRows(line: string, maxWidth: number): string[] {
  // The line's visible text, and each escape with the text offset it sits at.
  const escapes: { at: number; seq: string }[] = [];
  let plain = "";
  const escAt = new RegExp(ANSI_RE.source, "y");
  for (let i = 0; i < line.length; ) {
    escAt.lastIndex = i;
    const m = escAt.exec(line);
    if (m) {
      escapes.push({ at: plain.length, seq: m[0] });
      i += m[0].length;
    } else {
      plain += line[i];
      i++;
    }
  }

  const ranges = wrapRanges(plain, maxWidth);
  const rows: string[] = [];
  let open: string[] = []; // SGR sequences since the last full reset, in order
  let e = 0;
  for (let r = 0; r < ranges.length; r++) {
    const { start, end } = ranges[r];
    const last = r === ranges.length - 1;
    let keep = end;
    if (last) {
      let cells = visibleWidth(plain.slice(start, end));
      while (keep > start && plain[keep - 1] === " " && cells > maxWidth) {
        keep--;
        cells--;
      }
    } else {
      while (keep > start && plain[keep - 1] === " ") keep--;
    }

    let row = r > 0 ? open.join("") : "";
    let p = start;
    while (e < escapes.length && (last || escapes[e].at < end)) {
      const { at, seq } = escapes[e++];
      row += plain.slice(Math.min(p, keep), Math.min(at, keep));
      p = Math.max(p, at);
      row += seq;
      const sgr = SGR_RE.exec(seq);
      if (sgr) {
        const params = sgr[1];
        if (params === "" || params === "0") open = [];
        else if (params.startsWith("0;")) open = [seq];
        else open.push(seq);
      }
    }
    row += plain.slice(Math.min(p, keep), keep);
    if (open.length > 0) row += "\x1b[0m";
    rows.push(row);
  }
  return rows;
}

/**
 * Word-wraps `text` to `width` columns, each row prefixed with `indent` and
 * drawn in `style` (an SGR sequence) up to a reset. The rows are wrapped
 * `width - visibleWidth(indent)` wide, at least one column, by
 * wrapTextWithAnsi, so styles inside `text` carry across its breaks.
 */
export function wrapStyled(text: string, width: number, style = "", indent = ""): string[] {
  const rows = wrapTextWithAnsi(text, Math.max(1, width - visibleWidth(indent)));
  return rows.map((row) => (style === "" ? indent + row : `${style}${indent}${row}\x1b[0m`));
}

// Pad string to exactly `width` visible columns with spaces.
export function padToWidth(s: string, width: number): string {
  const w = visibleWidth(s);
  if (w >= width) return s;
  return s + " ".repeat(width - w);
}

/**
 * The plain text of `s` occupying display columns [from, to), with ANSI stripped.
 * Column-based rather than index-based so a wide character selects as the two
 * cells it actually occupies. A wide char straddling a boundary is included.
 */
export function sliceColumns(s: string, from: number, to = Infinity): string {
  const plain = stripAnsi(s);
  let col = 0;
  let out = "";
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    const w = charWidth(cp);
    if (col >= to) break;
    if (col + Math.max(w, 1) > from) out += ch;
    col += w;
  }
  return out;
}

// ─── Code block gutter ───────────────────────────────────────────────────────
//
// A code block is drawn behind a bar, one glyph per kind of row, so a selection
// can tell them apart from the row text alone:
//
//   ╭ sh                 the language label: frame, never copied
//   │ printf '%s\n' …    the first row of a code line
//   ┆ Chrome" --head…    a row the same line wrapped onto: copied without a newline
//
// A blockquote is drawn behind the same `│`, and is frame in the same way.
export const CODE_LABEL = "╭";
export const CODE_BAR = "│";
export const CODE_WRAP = "┆";

const MARKERS = "·●◉⋯›∞⚠◐◓◑◒";
// Base indent, the answer's marker when the block opens the answer, any indent
// the block's nesting added, then the glyph.
const codeGutter = (glyphs: string, after: string) => new RegExp(`^ {0,2}(?:[${MARKERS}] )? *[${glyphs}]${after}`, "u");
const CODE_ROW = codeGutter(`${CODE_BAR}${CODE_WRAP}`, " ?");
const CODE_LABEL_ROW = codeGutter(CODE_LABEL, " ");
const CODE_WRAP_ROW = codeGutter(CODE_WRAP, "");

/** True for a row that is frame from end to end — a code block's language label. */
export function isFrameRow(row: string): boolean {
  return CODE_LABEL_ROW.test(stripAnsi(row));
}

/** True for a row that continues the code line on the row above it. */
export function isWrapRow(row: string): boolean {
  return CODE_WRAP_ROW.test(stripAnsi(row));
}

/**
 * Cuts one line of code (plain text, no `\n`) into rows of at most `width`
 * cells that join back into exactly `line`. Unlike wrapTextWithAnsi, which
 * drops the spaces a row broke at, nothing is dropped: the spaces stay at the
 * end of the upper row, inside the width, so a copied command comes back
 * unchanged. A row breaks after the last space that fits and is followed by
 * more code, else after the last `/`, `-`, `_` or `.` that fits, else at the
 * width.
 */
export function wrapCodeLine(line: string, width: number): string[] {
  const w = Math.max(1, width);
  const cps = Array.from(line);
  const rows: string[] = [];
  let start = 0;
  for (;;) {
    let cells = 0;
    let fit = start;
    let word = false;
    let space = -1;
    let punct = -1;
    while (fit < cps.length && cells + cellWidth(cps[fit]) <= w) {
      const ch = cps[fit];
      cells += cellWidth(ch);
      fit++;
      if (ch !== " ") word = true;
      if (fit >= cps.length) break;
      if (ch === " " && word && cps[fit] !== " ") space = fit;
      else if (fit - 1 > start && WORD_BREAK_AFTER.has(ch)) punct = fit;
    }
    if (fit >= cps.length) {
      rows.push(cps.slice(start).join(""));
      return rows;
    }
    let end = space > 0 ? space : punct > 0 ? punct : Math.max(fit, start + 1);
    // A zero-width code point (a combining mark) stays with the one before it.
    while (end < cps.length && cellWidth(cps[end]) === 0) end++;
    rows.push(cps.slice(start, end).join(""));
    start = end;
  }
}

// Every transcript row is drawn with a structural left gutter: two spaces of
// base indent, often a marker glyph (`·` for a tool call, `●` for the answer,
// `›` for what you typed), and in a diff a line number and its +/- sign. None of
// it is content — it is the frame around the content — so a selection starts
// after it rather than through it, and a paste carries the text alone.
//
// Transcript text sits at column 4: the marker, when a row has one, takes
// columns 2–3, and the rows after it are indented to line up with it. So a row
// without a marker loses up to four columns of indent, and a wrapped answer or
// message copies flush left. Indentation belonging to the content itself
// survives: nothing past column 4 is skipped, so a list item or shell output
// nested inside a block keeps its own shape.
const GUTTERS: readonly RegExp[] = [
  // Capsule info box: the border, then the base indent and marker inside it.
  /^│ {0,2}[∞] ?/u,
  /^│ {0,2}/u,
  // A code block or blockquote row: whatever indent the transcript gave it, then
  // its bar. A copied command must not carry the bar into the shell.
  CODE_ROW,
  // A diff row: right-aligned line number, then the add/remove/context column.
  /^ {0,2}\s*\d+[-+ ] ?/u,
  // The fold line's +/- affordance. Spelled out rather than folded into the
  // marker set below, so it needs the base indent exactly — a `-` or `+` one
  // column in is a bullet or a diff sign, not this.
  /^ {2}[+-] /u,
  // Base indent plus one marker glyph. The marker has to be the first thing
  // after the indent — "  Changes · 1 file" carries a `·` that is text.
  /^ {0,2}[·●◉⋯›∞⚠◐◓◑◒] ?/u,
  // Base indent alone, on a row the renderers left unmarked: a heading at
  // column 2, or text continuing at column 4 under a marked row.
  /^ {0,4}/u,
];

/**
 * The display column at which `row`'s content begins, past the gutter the
 * transcript renderers draw to its left.
 */
export function contentStartColumn(row: string): number {
  const plain = stripAnsi(row);
  for (const gutter of GUTTERS) {
    const match = gutter.exec(plain);
    if (match && match[0].length > 0) return visibleWidth(match[0]);
  }
  return 0;
}
