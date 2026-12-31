import type { Component } from "../tui/index.js";
import { wrapTextWithAnsi, padToWidth } from "../tui/index.js";

/**
 * `text` with nothing in it that a terminal acts on: line breaks become `\n`, CSI sequences
 * go, then every other C0 or C1 character but `\n` and `\t`. The visible characters stay,
 * those after an unfinished sequence included.
 */
export function printableText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

// User messages in the scroll buffer are rendered as a full-width background
// bar.  The › prefix is at column 1, matching the input box exactly, so both
// visually sit on the same vertical rail.
//
//  [bg]                                        [reset]   ← top padding
//  [bg]  ›  message text that may wrap here    [reset]   ← content
//  [bg]     continuation is indented 3 cols    [reset]   ← wrap continuation
//  [bg]     ✗ refused: not delivered           [reset]   ← only when the capsule refused it
//  [bg]                                        [reset]   ← bottom padding
//
// A send a `/` entry made shows its compact row, with where the entry came from
// dimmed after it: `› /hello banana · claude`.
export class UserMessage implements Component {
  constructor(
    private text: string,
    private opts: { refused?: boolean; source?: string } = {},
  ) {}

  render(width: number): string[] {
    // "  › " = 4 visible columns (2×space + right-angle quotation + space)
    const prefixCols = 4;
    const innerWidth = Math.max(0, width - prefixCols);

    const BG    = "\x1b[48;2;40;46;62m"; // cold blue-gray background
    const ARROW = "\x1b[38;5;75m›\x1b[39m"; // accent-blue ›, reset fg after
    const RESET = "\x1b[0m";

    const paddingLine = BG + " ".repeat(width) + RESET;

    const body = printableText(this.text);
    const text = this.opts.source === undefined ? body : `${body}\x1b[2m · ${this.opts.source}\x1b[22m`;
    const wrapped = wrapTextWithAnsi(text, innerWidth);
    const lines: string[] = [];

    lines.push(paddingLine); // top padding

    for (let i = 0; i < wrapped.length; i++) {
      const raw = i === 0
        ? `  ${ARROW} ${wrapped[i]}`  // "  › text"  — › at col 2, text at col 4
        : `    ${wrapped[i]}`;         // "    text"   — continuation aligned at col 4
      lines.push(BG + padToWidth(raw, width) + RESET);
    }
    if (this.opts.refused) {
      lines.push(BG + padToWidth("    \x1b[31m✗ refused: not delivered\x1b[39m", width) + RESET);
    }

    lines.push(paddingLine); // bottom padding
    lines.push("");           // blank separator line below the block
    return lines;
  }
}
