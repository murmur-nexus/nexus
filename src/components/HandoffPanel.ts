import type { Focusable, KeyEvent } from "../tui/index.js";
import { truncateToWidth, wrapStyled } from "../tui/index.js";
import { HANDOFF_PANEL_MAX_ROWS, handoffRowText } from "../handoffs.js";
import type { HandoffRow } from "../handoffs.js";

export const HANDOFF_HINT = "↓ to choose a hand-off";
export const HANDOFF_FOCUSED_HINT = "↑↓ to choose · Enter to watch · x to clear a finished or failed row · Esc to go back";

const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

/**
 * The work a session handed on, one row each, drawn under its input: a nested hand-off
 * under the one that made it. Focused, it lets one row be chosen, opened (Enter, only
 * where nexus can reach the capsule) or cleared once it is over (`x`). It swallows every
 * key it is given, so nothing typed reaches the input behind it.
 */
export class HandoffPanel implements Focusable {
  focused = false;
  private rows: readonly HandoffRow[] = [];
  private now = 0;
  private selected = 0;
  // The first row shown, when more rows exist than fit.
  private top = 0;

  onOpen?: (rowId: string) => void;
  onDismiss?: (rowId: string) => void;
  /** Up from the first row, or Esc: give the focus back. */
  onLeave?: () => void;

  /** The rows to show, in tree order, timed against `now`. The chosen row stays chosen while it is listed. */
  setRows(rows: readonly HandoffRow[], now: number): void {
    const chosen = this.rows[this.selected]?.id;
    this.rows = rows;
    this.now = now;
    const at = chosen === undefined ? -1 : rows.findIndex((r) => r.id === chosen);
    this.selected = at >= 0 ? at : Math.min(this.selected, Math.max(0, rows.length - 1));
    this.scrollToSelection();
  }

  /** Rows still running: background tasks (subagents, shells) and capsules (members, sub-capsules). */
  runningCounts(): { tasks: number; capsules: number } {
    const counts = { tasks: 0, capsules: 0 };
    for (const row of this.rows) {
      if (row.state === "done" || row.state === "failed") continue;
      if (row.kind === "subagent" || row.kind === "background-shell") counts.tasks++;
      else counts.capsules++;
    }
    return counts;
  }

  get rowCount(): number {
    return this.rows.length;
  }

  selectFirst(): void {
    this.selected = 0;
    this.top = 0;
  }

  selectedRow(): HandoffRow | undefined {
    return this.rows[this.selected];
  }

  handleInput(event: KeyEvent): { consume: boolean } {
    const row = this.rows[this.selected];
    const plain = !event.ctrl && !event.alt;
    if (event.key === "down") {
      if (this.selected < this.rows.length - 1) this.selected++;
      this.scrollToSelection();
    } else if (event.key === "up") {
      if (this.selected === 0) this.onLeave?.();
      else this.selected--;
      this.scrollToSelection();
    } else if (event.key === "enter") {
      if (row && row.reach.kind === "reachable") this.onOpen?.(row.id);
    } else if (event.key === "x" && plain) {
      if (row && (row.state === "done" || row.state === "failed")) this.onDismiss?.(row.id);
    } else if (event.key === "escape") {
      this.onLeave?.();
    }
    return { consume: true };
  }

  render(width: number): string[] {
    if (this.rows.length === 0) return [];
    const lines: string[] = [];
    const shown = this.rows.slice(this.top, this.top + HANDOFF_PANEL_MAX_ROWS);
    shown.forEach((row, i) => {
      const chosen = this.focused && this.top + i === this.selected;
      const indent = row.depth > 0 ? "  ".repeat(row.depth) + "└ " : "";
      const text = truncateToWidth(`${chosen ? "› " : "  "}${indent}${handoffRowText(row, this.now)}`, width);
      lines.push(this.focused ? text : `${DIM}${text}${RESET}`);
    });
    const hidden = this.rows.length - shown.length;
    if (hidden > 0) lines.push(`${DIM}${truncateToWidth(`  ${hidden} more`, width)}${RESET}`);
    lines.push(...wrapStyled(this.focused ? HANDOFF_FOCUSED_HINT : HANDOFF_HINT, width, DIM, "  "));
    return lines;
  }

  private scrollToSelection(): void {
    const max = Math.max(0, this.rows.length - HANDOFF_PANEL_MAX_ROWS);
    if (this.selected < this.top) this.top = this.selected;
    if (this.selected >= this.top + HANDOFF_PANEL_MAX_ROWS) this.top = this.selected - HANDOFF_PANEL_MAX_ROWS + 1;
    this.top = Math.max(0, Math.min(this.top, max));
  }
}
