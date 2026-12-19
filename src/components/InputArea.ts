import type { Focusable } from "../tui/index.js";
import { Input } from "../tui/index.js";
import type { KeyEvent } from "../tui/index.js";
import type { ResolvedSlashEntry } from "./commandRegistry.js";
import { SlashMenu, matchSlashEntries } from "./SlashMenu.js";

export type InputMode = "active" | "working" | "disabled";

/** The most rows the prompt takes before it scrolls. */
export const INPUT_MAX_ROWS = 10;

/** Rows the prompt may take on a terminal `terminalRows` high: a third of it, 1 to INPUT_MAX_ROWS. */
export function inputMaxRows(terminalRows: number): number {
  if (!Number.isFinite(terminalRows)) return INPUT_MAX_ROWS;
  return Math.max(1, Math.min(INPUT_MAX_ROWS, Math.floor(terminalRows / 3)));
}

/** The entries the `/` list offers, asked once each time the list opens. */
export type SlashMenuSource = () => readonly ResolvedSlashEntry[];

/** The prompts Up brings back, newest first, and where a sent prompt is saved. */
export interface InputHistory {
  entries(): readonly string[];
  record(text: string): unknown;
}

export class InputArea implements Focusable {
  focused = false;
  private input = new Input();
  private mode: InputMode = "disabled";

  private slashSource: SlashMenuSource | null = null;
  private history: InputHistory | null = null;
  // Open while non-null. Filters the snapshot taken when it opened, so a
  // keystroke never asks the source again.
  private menu: SlashMenu | null = null;
  private snapshot: readonly ResolvedSlashEntry[] = [];
  // The `/` list rows the last render drew above the input, 0 when closed.
  private listRows = 0;

  onSubmit?: (value: string) => void;
  onValueChange?: (value: string) => void;
  onClear?: () => void;
  /**
   * Down that the input does not use (its last row, or a single row), at an empty
   * prompt with no `/` list open: whatever lies below the input takes it.
   */
  onDownAtEmpty?: () => void;
  /** Enter at an empty prompt, which sends nothing. */
  onEmptySubmit?: () => void;

  constructor() {
    this.input.onChange  = (v) => {
      // A recalled `/name` is sent as it was; the list would only trap the next Up.
      if (this.input.recalling) this.closeMenu();
      else this.updateMenu(v);
      this.onValueChange?.(v);
    };
    this.input.onSubmit  = (v) => {
      const trimmed = v.trim();
      // Saved before the send, so one that is then refused is still there to Up to.
      if (trimmed) {
        this.history?.record(trimmed);
        this.onSubmit?.(trimmed);
      } else if (v === "") {
        this.onEmptySubmit?.();
      }
      this.input.clear();
    };
  }

  /** What the prompt does with keys now: reads them (`active`), ignores them while a turn runs (`working`), or is off (`disabled`). */
  getMode(): InputMode {
    return this.mode;
  }

  setMode(mode: InputMode): void {
    this.mode = mode;
    this.input.focused = mode === "active" && this.focused;
    if (mode !== "active") this.closeMenu();
  }

  setSlashSource(source: SlashMenuSource | null): void {
    this.slashSource = source;
    if (!source) this.closeMenu();
  }

  /** Where sent prompts are saved and Up finds them; null keeps none. */
  setHistory(history: InputHistory | null): void {
    this.history = history;
    this.input.setHistorySource(history ? () => history.entries() : null);
  }

  get value(): string { return this.input.getValue(); }

  /** True while the `/` list is open, even when nothing matches. */
  get slashMenuOpen(): boolean { return this.menu !== null; }

  selectedAddress(): string | undefined {
    return this.menu?.selected()?.address;
  }

  handleInput(event: KeyEvent): { consume: boolean } | void {
    if (this.mode !== "active") return;
    const { key, ctrl } = event;
    if (this.menu) {
      const menu = this.menu;
      if (key === "down" || (key === "tab" && !event.shift)) {
        menu.move(1);
        return { consume: true };
      }
      if (key === "up" || (key === "tab" && event.shift)) {
        menu.move(-1);
        return { consume: true };
      }
      // Keeps the text. The list opens only on a value change, so it stays
      // closed until the next edit, and a second Esc clears as usual.
      if (key === "escape") {
        this.closeMenu();
        return { consume: true };
      }
      if (key === "enter" && menu.items().length > 0) {
        const item = menu.selected()!;
        // The trailing space closes the list through the value change.
        this.input.setValue("/" + item.address + " ");
        if (item.entry.argumentHint) this.input.setGhost(item.entry.argumentHint);
        return { consume: true };
      }
    }
    if ((ctrl && key === "l") || key === "escape") {
      this.input.discard();
      this.onClear?.();
      return { consume: true };
    }
    const result = this.input.handleInput(event);
    if (
      key === "down" && !ctrl && !event.alt && !result?.consume
      && this.input.getValue() === "" && !this.menu && this.onDownAtEmpty
    ) {
      this.onDownAtEmpty();
      return { consume: true };
    }
    return result;
  }

  render(width: number, maxRows = INPUT_MAX_ROWS): string[] {
    this.listRows = 0;
    if (this.mode !== "active") return ["  \x1b[2m› _\x1b[0m"];
    this.input.focused = this.focused;
    const rows = this.input.render(width, "  › ", maxRows);
    if (!this.menu) return rows;
    const list = this.menu.render(width);
    this.listRows = list.length;
    return [...list, ...rows];
  }

  /** A click on rendered row `row`: moves the cursor when it is on the input, never on the list. */
  handleClick(x: number, row: number): boolean {
    if (this.mode !== "active" || row < this.listRows) return false;
    return this.input.clickAt(row - this.listRows, x);
  }

  private updateMenu(value: string): void {
    const qualifies = this.mode === "active"
      && this.slashSource !== null
      && value.startsWith("/")
      && !/\s/.test(value);
    if (!qualifies) {
      this.closeMenu();
      return;
    }
    if (!this.menu) {
      this.snapshot = this.slashSource!();
      this.menu = new SlashMenu();
    }
    this.menu.setItems(matchSlashEntries(this.snapshot, value.slice(1)));
  }

  private closeMenu(): void {
    this.menu = null;
    this.snapshot = [];
  }
}
