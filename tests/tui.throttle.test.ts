import { test, describe, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Component } from "../src/tui/tui.js";
import type { Terminal } from "../src/tui/terminal.js";

class StubTerminal {
  width = 80;
  height = 24;
  writes: string[] = [];
  onResize?: () => void;

  write(data: string): void { this.writes.push(data); }
  start(onResize: () => void): void { this.onResize = onResize; }
  stop(): void {}
  addInputHandler(): void {}
}

class CountingComponent implements Component {
  renderCount = 0;
  render(_width: number): string[] {
    this.renderCount++;
    return [`frame ${this.renderCount}`];
  }
}

// Lets queued setImmediate callbacks run: requestRender() schedules its
// render with setImmediate, which the mock timers below leave real.
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

// setTimeout is mocked so the debounce window is measured on a virtual clock:
// with real sleeps, a loaded machine lets the 40ms timer fire between calls.
describe("TUI.requestRenderThrottled", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  test("is a trailing-edge debounce that resets on every call, not a fixed-rate limiter", async () => {
    const stub = new StubTerminal();
    const tui = new TUI(stub as unknown as Terminal);
    const child = new CountingComponent();
    tui.addChild(child);
    tui.start();
    await flush();

    child.renderCount = 0;
    stub.writes = [];

    // Five calls in quick succession, each well within the 40ms window, must
    // collapse into exactly one render fired ~40ms after the *last* call —
    // a fixed-rate limiter would have rendered at least once already by now.
    for (let i = 0; i < 5; i++) {
      tui.requestRenderThrottled(40);
      mock.timers.tick(10);
      await flush();
    }
    assert.equal(child.renderCount, 0, "no render should have fired yet — each call reset the timer");

    mock.timers.tick(29);
    await flush();
    assert.equal(child.renderCount, 0, "the render must not fire before 40ms after the last call");

    mock.timers.tick(1);
    await flush();
    assert.equal(child.renderCount, 1, "exactly one trailing-edge render should fire after the last call");

    mock.timers.tick(100);
    await flush();
    assert.equal(child.renderCount, 1, "no further render should follow");
  });

  test("requestRender() cancels a pending throttled render so the two never race", async () => {
    const stub = new StubTerminal();
    const tui = new TUI(stub as unknown as Terminal);
    const child = new CountingComponent();
    tui.addChild(child);
    tui.start();
    await flush();

    child.renderCount = 0;
    tui.requestRenderThrottled(40);
    mock.timers.tick(5);
    tui.requestRender(); // immediate render should win
    await flush();
    assert.equal(child.renderCount, 1, "the immediate render should have fired");

    mock.timers.tick(100); // if the throttled timer weren't cancelled, a second render would land here
    await flush();
    assert.equal(child.renderCount, 1, "the cancelled throttled render must not fire a second time");
  });
});
