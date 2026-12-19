// A one-key question in the input's place: `y` answers yes, any other key no. It asks
// what it is given and knows nothing of what the answer does.

import type { Focusable, KeyEvent } from "../tui/index.js";
import { wrapStyled } from "../tui/index.js";

const BOLD = "\x1b[1m";

export class KeyQuestion implements Focusable {
  focused = false;

  /** Told the answer once: true only for `y` with no Ctrl, Alt or Super. */
  onAnswer?: (yes: boolean) => void;

  private answered = false;

  constructor(private readonly question: string) {}

  /**
   * Any key answers and is consumed. A mouse event the screen did not take is no
   * answer: it passes on, unconsumed.
   */
  handleInput(event: KeyEvent): { consume: boolean } {
    if (event.mouse) return { consume: false };
    this.answer(event.key === "y" && !event.ctrl && !event.alt && !event.super);
    return { consume: true };
  }

  /** Answers as if a key had; nothing after the first answer counts. */
  answer(yes: boolean): void {
    if (this.answered) return;
    this.answered = true;
    this.onAnswer?.(yes);
  }

  render(width: number): string[] {
    return wrapStyled(this.question, width, BOLD, "  ");
  }
}
