// A slow scroll moves one row per wheel tick; a fast one moves
// WHEEL_FAST_LINES; a reversal starts again at one row.

import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import type { KeyEvent } from "../src/tui/keys.js";
import { WHEEL_FAST_LINES, WHEEL_SPARSE_MS } from "../src/tui/screen.js";

class StubTerminal {
  width = 80;
  height = 24;
  writes: string[] = [];
  handler: InputHandler | undefined;

  write(data: string): void { this.writes.push(data); }
  start(_onResize: () => void): void {}
  stop(): void {}
  addInputHandler(handler: InputHandler): void { this.handler = handler; }
}

function event(key: string): KeyEvent {
  return { raw: "", key, ctrl: false, shift: false, alt: false };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

// Only Date is mocked, so the renders scheduled with setImmediate still run.
describe("wheel step in the TUI (S5)", () => {
  beforeEach(() => mock.timers.enable({ apis: ["Date"] }));
  afterEach(() => mock.timers.reset());

  async function scrolledTui(): Promise<{ tui: TUI; tick: (key: string, afterMs: number) => Promise<number> }> {
    const stub = new StubTerminal();
    const tui = new TUI(stub as unknown as Terminal);
    tui.start();
    await flush();
    tui.commit(Array.from({ length: 200 }, (_, i) => `row ${i}`));
    await flush();
    // A page up leaves the view well inside history, with room both ways.
    stub.handler!(event("pageup"));
    await flush();
    mock.timers.tick(WHEEL_SPARSE_MS * 10);
    const tick = async (key: string, afterMs: number): Promise<number> => {
      mock.timers.tick(afterMs);
      const before = tui.historyRowAt(0)!;
      stub.handler!(event(key));
      await flush();
      return tui.historyRowAt(0)! - before;
    };
    return { tui, tick };
  }

  test("ticks WHEEL_SPARSE_MS apart each move one row", async () => {
    const { tui, tick } = await scrolledTui();
    assert.equal(tui.isScrolled, true);
    for (let i = 0; i < 5; i++) assert.equal(await tick("wheelup", WHEEL_SPARSE_MS), -1);
    for (let i = 0; i < 5; i++) assert.equal(await tick("wheeldown", WHEEL_SPARSE_MS), 1);
  });

  test("a burst moves one row, then WHEEL_FAST_LINES per tick", async () => {
    const { tick } = await scrolledTui();
    assert.equal(await tick("wheelup", 10), -1);
    for (let i = 0; i < 4; i++) assert.equal(await tick("wheelup", 10), -WHEEL_FAST_LINES);
  });

  test("a reversal mid-burst moves one row", async () => {
    const { tick } = await scrolledTui();
    await tick("wheelup", 10);
    assert.equal(await tick("wheelup", 10), -WHEEL_FAST_LINES);
    assert.equal(await tick("wheeldown", 10), 1);
    assert.equal(await tick("wheeldown", 10), WHEEL_FAST_LINES);
  });
});
