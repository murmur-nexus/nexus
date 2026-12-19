import type { Focusable } from "../tui/index.js";
import { Input, truncateToWidth, wrapTextWithAnsi } from "../tui/index.js";
import type { KeyEvent } from "../tui/index.js";
import { INPUT_MAX_ROWS } from "./InputArea.js";

export class InputRequiredOverlay implements Focusable {
  focused = false;
  private input = new Input();

  onSubmit?: (value: string) => void;

  constructor(private prompt: string) {
    this.input.focused = true;
    this.input.onSubmit = (v) => {
      const trimmed = v.trim();
      if (trimmed) {
        this.onSubmit?.(trimmed);
        this.input.clear();
      }
    };
  }

  handleInput(event: KeyEvent): { consume: boolean } | void {
    return this.input.handleInput(event);
  }

  render(width: number, maxRows = INPUT_MAX_ROWS): string[] {
    const inner = Math.max(0, width - 2);
    const lines: string[] = [];
    lines.push(" " + truncateToWidth("\x1b[2magent is waiting for your input:\x1b[0m", inner));
    for (const pl of wrapTextWithAnsi(`"${this.prompt}"`, inner)) {
      lines.push(" " + pl);
    }
    lines.push("");
    lines.push(...this.input.render(width, " › ", maxRows));
    return lines;
  }
}
