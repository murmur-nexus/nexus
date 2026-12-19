import { Lexer } from "marked";
import type { Token, Tokens } from "marked";
import { wrapTextWithAnsi, wrapCodeLine, CODE_LABEL, CODE_BAR, CODE_WRAP, visibleWidth, padToWidth } from "./tui/index.js";

// ─── HTML entity decoding ──────────────────────────────────────────────────────
//
// marked is an HTML renderer: its lexer HTML-encodes characters like ' → &#39;
// and & → &amp; in token .text fields. Decode them before writing to the terminal.

function decodeHtml(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

// ─── Wrapping ──────────────────────────────────────────────────────────────────
//
// Every row goes through wrapTextWithAnsi, which breaks between words and
// carries the inline styles (bold, italic, …) onto each row of a wrapped line.

// ─── Inline token renderer ─────────────────────────────────────────────────────

function renderInline(tokens: Token[]): string {
  return tokens.map(renderInlineToken).join("");
}

function renderInlineToken(token: Token): string {
  switch (token.type) {
    case "text": {
      const t = token as Tokens.Text;
      return t.tokens ? renderInline(t.tokens) : decodeHtml(t.text);
    }
    case "strong": {
      const t = token as Tokens.Strong;
      return `\x1b[1m${renderInline(t.tokens ?? [])}\x1b[22m`;
    }
    case "em": {
      const t = token as Tokens.Em;
      return `\x1b[3m${renderInline(t.tokens ?? [])}\x1b[23m`;
    }
    case "codespan": {
      const t = token as Tokens.Codespan;
      return `\x1b[7m ${decodeHtml(t.text)} \x1b[27m`;
    }
    case "link": {
      const t = token as Tokens.Link;
      const label = renderInline(t.tokens ?? []) || t.text;
      const href = t.href ?? "";
      const plain = label.replace(/\x1b\[[0-9;]*m/g, "");
      // Show href only when it differs from the visible label text
      return href && href !== plain ? `${label} \x1b[2m(${href})\x1b[22m` : label;
    }
    case "image": {
      const t = token as Tokens.Image;
      return `\x1b[2m[${t.text}]\x1b[22m`;
    }
    case "del": {
      const t = token as Tokens.Del;
      return `\x1b[9m${renderInline(t.tokens ?? [])}\x1b[29m`;
    }
    case "br":
      return "\n";
    case "escape": {
      const t = token as Tokens.Escape;
      return t.text;
    }
    case "html": {
      const t = token as Tokens.HTML;
      return t.text.replace(/<[^>]*>/g, "");
    }
    default:
      return (token as { raw?: string }).raw ?? "";
  }
}

// ─── Block token renderer ──────────────────────────────────────────────────────

function renderBlocks(tokens: Token[], width: number, out: string[]): void {
  for (const t of tokens) renderBlock(t, width, out);
}

function renderBlock(token: Token, width: number, out: string[]): void {
  switch (token.type) {
    case "space":
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
      break;

    case "paragraph": {
      const t = token as Tokens.Paragraph;
      for (const line of wrapTextWithAnsi(renderInline(t.tokens ?? []), width)) out.push(line);
      out.push("");
      break;
    }

    // Block-level text appears inside tight list items
    case "text": {
      const t = token as Tokens.Text;
      const inline = t.tokens ? renderInline(t.tokens) : decodeHtml(t.text);
      for (const line of wrapTextWithAnsi(inline, width)) out.push(line);
      break;
    }

    case "heading": {
      const t = token as Tokens.Heading;
      const inline = renderInline(t.tokens ?? []);
      // The level is said by the styling, not by the `#`s: a bold `### Title`
      // reads as markdown that was never rendered. A terminal has no font
      // sizes, so the top two levels are underlined bold and the rest bold.
      const styled =
        t.depth <= 2
          ? `\x1b[1m\x1b[4m${inline}\x1b[0m`
          : `\x1b[1m${inline}\x1b[0m`;
      for (const line of wrapTextWithAnsi(styled, width)) out.push(line);
      out.push("");
      break;
    }

    case "code": {
      const t = token as Tokens.Code;
      const codeWidth = Math.max(1, width - 2);
      // Each kind of row has its own glyph, so a copy can drop the label and
      // rejoin a wrapped line — see CODE_LABEL in tui/utils.ts.
      if (t.lang) {
        for (const row of wrapTextWithAnsi(t.lang, codeWidth)) out.push(`\x1b[2m${CODE_LABEL} ${row}\x1b[0m`);
      }
      for (const codeLine of decodeHtml(t.text).split("\n")) {
        wrapCodeLine(codeLine, codeWidth).forEach((row, i) => {
          out.push(`\x1b[2m${i === 0 ? CODE_BAR : CODE_WRAP}\x1b[0m ${row}`);
        });
      }
      out.push("");
      break;
    }

    case "blockquote": {
      const t = token as Tokens.Blockquote;
      const inner: string[] = [];
      renderBlocks(t.tokens ?? [], Math.max(0, width - 2), inner);
      for (const line of inner) {
        out.push(line === "" ? "" : `\x1b[2m│\x1b[0m ${line}`);
      }
      break;
    }

    case "list": {
      const t = token as Tokens.List;
      let counter = typeof t.start === "number" ? t.start : 1;
      for (const item of t.items) {
        const bullet = t.ordered ? `${counter++}. ` : "• ";
        const itemOut: string[] = [];
        renderBlocks(
          item.tokens ?? [],
          Math.max(0, width - 2 - bullet.length),
          itemOut,
        );
        while (itemOut.length > 0 && itemOut[itemOut.length - 1] === "") itemOut.pop();
        let first = true;
        for (const line of itemOut) {
          if (line === "") { out.push(""); continue; }
          out.push(first ? `  ${bullet}${line}` : `  ${" ".repeat(bullet.length)}${line}`);
          first = false;
        }
        if (t.loose) out.push("");
      }
      out.push("");
      break;
    }

    case "hr":
      out.push(`\x1b[2m${"─".repeat(Math.min(width, 40))}\x1b[0m`);
      out.push("");
      break;

    case "table":
      out.push(...renderTable(token as Tokens.Table, width));
      out.push("");
      break;

    default:
      if (Array.isArray((token as Record<string, unknown>).tokens)) {
        const inline = renderInline((token as { tokens: Token[] }).tokens);
        for (const line of wrapTextWithAnsi(inline, width)) out.push(line);
        out.push("");
      }
      break;
  }
}

// ─── Tables ────────────────────────────────────────────────────────────────────
//
// A table is a grid: every cell padded to its column's width, columns joined by
// a dim `│` with a space either side, and a header rule exactly as wide as the
// table with a `┼` under each separator. Lines start with the first cell's text,
// never with `│`, so copy and selection do not take a table line for a code or
// quote gutter. A table wider than `width` wraps its cells inside their columns;
// one too narrow for three cells per column is printed as `Header: value` lines.

const TABLE_SEP = " \x1b[2m│\x1b[0m ";
const TABLE_SEP_WIDTH = 3;
const MIN_COLUMN_WIDTH = 3;

type Align = "left" | "right" | "center" | null;

/** Bold each hard line of `s` on its own, so a `<br>` in a header keeps both halves bold. */
function boldLines(s: string): string {
  return s.split("\n").map((l) => `\x1b[1m${l}\x1b[22m`).join("\n");
}

/** The widest hard line of a rendered cell, at least 1. */
function naturalWidth(cell: string): number {
  return Math.max(1, ...cell.split("\n").map((l) => visibleWidth(l)));
}

/**
 * Column widths that fit `avail`: a column narrow enough to keep its natural
 * width keeps it, and the rest share what is left evenly, the leftmost taking
 * the remainder one cell each.
 */
function fitColumns(natural: number[], avail: number): number[] {
  const widths = natural.slice();
  let left = natural.map((_, i) => i);
  let remaining = avail;
  for (;;) {
    const share = Math.floor(remaining / left.length);
    const keep = left.filter((i) => natural[i] <= share);
    if (keep.length === 0) break;
    for (const i of keep) remaining -= natural[i];
    left = left.filter((i) => natural[i] > share);
    if (left.length === 0) return widths;
  }
  const share = Math.floor(remaining / left.length);
  let extra = remaining - share * left.length;
  for (const i of left) {
    widths[i] = share + (extra > 0 ? 1 : 0);
    if (extra > 0) extra--;
  }
  return widths;
}

/** `s` padded to `w` cells as `align` says; `last` drops the padding on the right. */
function alignCell(s: string, w: number, align: Align, last: boolean): string {
  const pad = Math.max(0, w - visibleWidth(s));
  if (align === "right") return " ".repeat(pad) + s;
  if (align === "center") {
    const before = Math.floor(pad / 2);
    return " ".repeat(before) + s + (last ? "" : " ".repeat(pad - before));
  }
  return last ? s : padToWidth(s, w);
}

function renderTable(t: Tokens.Table, width: number): string[] {
  const max = Math.max(1, width);
  const n = t.header.length;
  if (n === 0) return [];
  const header = t.header.map((c) => boldLines(renderInline(c.tokens ?? [])));
  const rows = t.rows.map((row) =>
    Array.from({ length: n }, (_, c) => renderInline(row[c]?.tokens ?? [])),
  );
  const align: Align[] = Array.from({ length: n }, (_, c) => (t.align[c] ?? null));

  const natural = header.map((h, c) => Math.max(naturalWidth(h), ...rows.map((r) => naturalWidth(r[c]))));
  const avail = max - TABLE_SEP_WIDTH * (n - 1);
  const total = natural.reduce((a, b) => a + b, 0);

  if (total > avail && avail < MIN_COLUMN_WIDTH * n) {
    const out: string[] = [];
    rows.forEach((row, r) => {
      if (r > 0) out.push("");
      for (let c = 0; c < n; c++) out.push(...wrapTextWithAnsi(`${header[c]}: ${row[c]}`, max));
    });
    return out;
  }

  const widths = total <= avail ? natural : fitColumns(natural, avail);
  const gridRow = (cells: string[]): string[] => {
    const pieces = cells.map((cell, c) => wrapTextWithAnsi(cell, widths[c]));
    const height = Math.max(...pieces.map((p) => p.length));
    const lines: string[] = [];
    for (let k = 0; k < height; k++) {
      let line = "";
      for (let c = 0; c < n; c++) {
        const last = c === n - 1;
        const piece = pieces[c][k] ?? "";
        const text = last && piece === "" ? "" : alignCell(piece, widths[c], align[c], last);
        if (c > 0) line += last && text === "" ? TABLE_SEP.trimEnd() : TABLE_SEP;
        line += text;
      }
      lines.push(line);
    }
    return lines;
  };

  return [
    ...gridRow(header),
    `\x1b[2m${widths.map((w) => "─".repeat(w)).join("─┼─")}\x1b[0m`,
    ...rows.flatMap(gridRow),
  ];
}

// ─── Public API ────────────────────────────────────────────────────────────────
//
// Single-entry memo: during streaming the same accumulated content is re-rendered
// on every spinner tick. The cache makes spinner ticks free when no new token has
// arrived since the last render.

let _memoContent = "";
let _memoWidth = 0;
let _memoResult: string[] = [];

/**
 * Render markdown `content` to an array of ANSI-styled terminal lines at the
 * given `width`. Trailing blank lines are stripped — callers add their own
 * vertical spacing. The entire accumulated string is always re-parsed from
 * scratch so that markdown spanning multiple streaming chunks is handled
 * correctly.
 */
export function renderMarkdown(content: string, width: number): string[] {
  if (content === _memoContent && width === _memoWidth) return _memoResult;
  const tokens = new Lexer({ gfm: true, breaks: false }).lex(content);
  const lines: string[] = [];
  renderBlocks(tokens, width, lines);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  _memoContent = content;
  _memoWidth = width;
  _memoResult = lines;
  return lines;
}
