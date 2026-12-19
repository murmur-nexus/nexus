// Standalone exerciser for the full-screen renderer. Not wired into the
// `nexus` binary — run directly with `tsx src/tui/demo.ts`.
//
// Set NEXUS_DEMO_CRASH=1 to make the growing-text component throw on its
// second render, to exercise the uncaught-exception restore path.
//
// Set NEXUS_DEMO_LINES=<n> to start with n committed rows, a transcript long
// enough to scroll through without a capsule. NEXUS_DEBUG_INPUT=1 and
// NEXUS_DEBUG_RENDER=1 log reads and frames as in nexus itself.

import { Terminal } from "./terminal.js";
import { TUI, type Component } from "./tui.js";
import { padToWidth } from "./utils.js";
import { matchesKey } from "./keys.js";

class GrowingText implements Component {
  private tick = 0;
  private renderCount = 0;

  grow(): void { this.tick++; }

  render(width: number): string[] {
    this.renderCount++;
    if (process.env.NEXUS_DEMO_CRASH === "1" && this.renderCount === 2) {
      throw new Error("NEXUS_DEMO_CRASH: intentional crash on second render");
    }
    const text = "growing… " + "*".repeat(this.tick % Math.max(1, width - 10));
    return [padToWidth(text, width)];
  }
}

class Footer implements Component {
  render(width: number): string[] {
    return [padToWidth(`resize me — ${width} cols wide`, width)];
  }
}

const terminal = new Terminal();
const tui = new TUI(terminal);

const growing = new GrowingText();
const footer = new Footer();

tui.addChild(growing);
tui.addChild(footer);

tui.start();

const demoLines = Number(process.env.NEXUS_DEMO_LINES);
if (Number.isInteger(demoLines) && demoLines > 0) {
  const rows: string[] = [];
  for (let i = 1; i <= demoLines; i++) {
    rows.push(`committed line #${i} ${"·".repeat(i % 40)} the quick brown fox jumps over the lazy dog`);
  }
  tui.commit(rows);
}

let commits = 0;
setInterval(() => {
  growing.grow();
  tui.requestRender();
}, 100);

setInterval(() => {
  commits++;
  tui.commit([`committed line #${commits}`]);
}, 500);

// No SIGINT handler here on purpose: terminal.ts installs a process-level
// restore-and-exit handler on start() that covers signals, uncaught exceptions
// and process.exit from anywhere in the process, unconditionally. In raw mode
// Ctrl-C is a keypress rather than SIGINT, so it exits here.
tui.addInputListener((event) => {
  if (matchesKey(event, "ctrl+c")) process.exit(0);
});
