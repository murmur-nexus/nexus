// A stub terminal that keeps the input handler the TUI registers, so a test can press
// keys through the whole chain the real terminal drives: keybindings, then input
// listeners, then the focused component.
import { parseKey } from "../../src/tui/keys.js";
import type { KeyEvent } from "../../src/tui/keys.js";
import type { InputHandler } from "../../src/tui/terminal.js";

const NAMED: Record<string, string> = {
  enter: "\r",
  escape: "\x1b",
  backspace: "\x7f",
  tab: "\t",
  space: " ",
  up: "\x1b[A",
  down: "\x1b[B",
};

/** The event a key spec stands for: `"a"`, `"enter"`, `"escape"`, `"ctrl+c"`. */
export function keyEvent(spec: string): KeyEvent {
  const ctrl = /^ctrl\+([a-z])$/.exec(spec);
  if (ctrl) return parseKey(String.fromCharCode(ctrl[1].charCodeAt(0) - 96));
  return parseKey(NAMED[spec] ?? spec);
}

export class KeyTerminal {
  width = 100;
  height = 30;
  writes: string[] = [];
  private handler: InputHandler | undefined;

  write(data: string): void { this.writes.push(data); }
  start(_onResize: () => void): void {}
  stop(): void {}
  addInputHandler(handler: InputHandler): void { this.handler = handler; }

  /** Presses one key, through everything the TUI routes keys to. Returns the handler's answer. */
  press(spec: string): { consume: boolean } | void {
    if (!this.handler) throw new Error("no input handler: start the TUI first");
    return this.handler(keyEvent(spec));
  }

  /** Presses each character of `text` in turn. */
  type(text: string): void {
    for (const ch of text) this.press(ch);
  }
}
