import { wrapTextWithAnsi } from "../tui/index.js";
import { padToWidth } from "../tui/index.js";

// Warning block — rendered once into the scroll buffer.
//
// Dark red full-width background, matching the UserMessage style but in red.
// ⚠ prefix at col 2 (same rail as ●, ›, etc.), text at col 4.
//
//  [bg]                                        [reset]   ← top padding
//  [bg]  ⚠  title line                         [reset]   ← title (bright)
//  [bg]     detail line (may wrap)             [reset]   ← detail (dim)
//  [bg]                                        [reset]   ← bottom padding
//

/** The warning palette's dark crimson background, shared with the containment banner. */
export const WARNING_BG = "\x1b[48;2;62;16;16m";

export class WarningMessage {
  constructor(
    private title: string,
    private detail: string,
  ) {}

  render(width: number): string[] {
    const BG      = WARNING_BG;             // dark crimson background
    const RESET   = "\x1b[0m";
    const BRIGHT  = "\x1b[97m";             // bright white fg (title + icon)
    const ENDFG   = "\x1b[39m";             // reset fg only, keeps BG
    const DIM     = "\x1b[2m";
    const ENDDIM  = "\x1b[22m";             // reset bold/dim only, keeps BG

    const prefixCols = 4;
    const innerWidth = Math.max(0, width - prefixCols);
    const paddingLine = BG + " ".repeat(width) + RESET;

    const titleLines  = wrapTextWithAnsi(this.title, innerWidth);
    const detailLines = wrapTextWithAnsi(this.detail, innerWidth);

    const result: string[] = [paddingLine];

    for (let i = 0; i < titleLines.length; i++) {
      const raw = i === 0
        ? `  ${BRIGHT}⚠${ENDFG} ${titleLines[i]}`   // ⚠ at col 2, text at col 4
        : `    ${titleLines[i]}`;                      // continuation at col 4
      result.push(BG + padToWidth(raw, width) + RESET);
    }

    for (let i = 0; i < detailLines.length; i++) {
      const raw = `    ${DIM}${detailLines[i]}${ENDDIM}`;
      result.push(BG + padToWidth(raw, width) + RESET);
    }

    result.push(paddingLine, "");
    return result;
  }
}
