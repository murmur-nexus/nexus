// A config that differs from the default is applied as the session view opens. Rows
// committed above it before then — the launch notices index.ts commits — stay.
import { test } from "node:test";
import assert from "node:assert/strict";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import { TUI, stripAnsi } from "../src/tui/index.js";
import type { Terminal } from "../src/tui/terminal.js";
import { DEFAULT_CONFIG } from "../src/config.js";

class StubTerminal {
  width = 120;
  height = 24;
  write(): void {}
  start(): void {}
  stop(): void {}
  addInputHandler(): void {}
}

const NOTICE = "Continuing a conversation a plain `mur run` started under /p/workdir. This run works in /p.";

function history(tui: TUI): string[] {
  return ((tui as unknown as { history: string[] }).history).map(stripAnsi);
}

test("a non-default config applied as the session opens keeps the notice committed before it", () => {
  const tui = new TUI(new StubTerminal() as unknown as Terminal);
  tui.start();
  try {
    tui.commit([`\x1b[2m${NOTICE}\x1b[0m`]);
    const screen = new SessionScreen(tui, "/p", { kind: "none" } as never);
    screen.setConfig({ ...DEFAULT_CONFIG, thinkingLayout: "linear", helperRemarks: "off" });
    assert.deepEqual(history(tui), [NOTICE]);
  } finally {
    tui.stop();
  }
});
