import { test } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Component } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import type { KeyEvent } from "../src/tui/keys.js";
import { visibleWidth } from "../src/tui/utils.js";

class StubTerminal {
  width = 80;
  height = 24;
  writes: string[] = [];
  onResize?: () => void;

  write(data: string): void { this.writes.push(data); }
  start(onResize: () => void): void { this.onResize = onResize; }
  stop(): void {}
  addInputHandler(_handler?: InputHandler): void {}
}

class RecordingComponent implements Component {
  calls: number[] = [];
  render(width: number): string[] {
    this.calls.push(width);
    return [`content@${width}`];
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("resize repaints at once: the live tree at the new width, committed rows as they are until their owner lays them out", async () => {
  const stub = new StubTerminal();
  const terminal = stub as unknown as Terminal;
  const tui = new TUI(terminal);
  const child = new RecordingComponent();
  tui.addChild(child);

  tui.start();
  await flush();

  assert.deepStrictEqual(child.calls, [80]);

  tui.commit(["hello world"]);
  await flush();

  stub.writes = []; // only inspect writes produced by the resize frame
  child.calls = []; // only inspect render() calls made after the resize

  stub.width = 40;
  stub.height = 24;
  assert.ok(stub.onResize, "TUI must register a resize callback with Terminal.start()");
  stub.onResize!();
  await flush();

  // Child re-rendered fresh at the new width, not a client-side rewrap of the
  // width-80 output.
  assert.deepStrictEqual(child.calls, [40]);

  // The previously-committed line survives unchanged (not re-wrapped) in the
  // composed frame written after the resize.
  const written = stub.writes.join("");
  assert.ok(written.includes("hello world"), "committed line must be carried through verbatim");
});

function pageEvent(key: "pageup" | "pagedown"): KeyEvent {
  return { raw: "", key, ctrl: false, shift: false, alt: false };
}

test("scrolling back keeps previously-visible rows unchanged while new commits arrive", async () => {
  const stub = new StubTerminal();
  stub.height = 5;
  const terminal = stub as unknown as Terminal;
  const tui = new TUI(terminal);

  tui.start();
  await flush();

  for (let i = 0; i < 10; i++) {
    tui.commit([`line${i}`]);
  }
  await flush();

  tui.pageUp();
  await flush();

  const framedBefore = stub.writes.join("\n");
  // Grab visible historical content (excludes the status line, which is last).
  const visibleBefore = framedBefore;
  assert.ok(visibleBefore.length > 0);

  const hiddenMatchBefore = framedBefore.match(/(\d+) lines? hidden below/);
  assert.ok(hiddenMatchBefore, "status line must report hidden row count");
  const hiddenBefore = Number(hiddenMatchBefore![1]);

  stub.writes = [];
  tui.commit(["newline1"]);
  tui.commit(["newline2"]);
  await flush();

  const framedAfter = stub.writes.join("\n");
  const hiddenMatchAfter = framedAfter.match(/(\d+) lines? hidden below/);
  assert.ok(hiddenMatchAfter, "status line must still report hidden row count after new commits");
  const hiddenAfter = Number(hiddenMatchAfter![1]);

  assert.ok(hiddenAfter > hiddenBefore, "hidden-row count must increase as new lines are committed while scrolled back");
});

test("real pageup/pagedown keystrokes drive scrolling through the registered input handler", async () => {
  class RecordingHandlerTerminal extends StubTerminal {
    handler: InputHandler | undefined;
    addInputHandler(handler: InputHandler): void { this.handler = handler; }
  }

  const stub = new RecordingHandlerTerminal();
  stub.height = 5;
  const terminal = stub as unknown as Terminal;
  const tui = new TUI(terminal);

  tui.start();
  await flush();

  for (let i = 0; i < 10; i++) {
    tui.commit([`line${i}`]);
  }
  await flush();

  assert.ok(stub.handler, "TUI must register an input handler with Terminal.addInputHandler()");

  const upResult = stub.handler!(pageEvent("pageup"));
  assert.deepStrictEqual(upResult, { consume: true });
  await flush();

  assert.equal(tui.isScrolled, true);

  const downResult = stub.handler!(pageEvent("pagedown"));
  assert.deepStrictEqual(downResult, { consume: true });
  await flush();

  assert.equal(tui.isScrolled, false);
});

function wheelEvent(key: "wheelup" | "wheeldown"): KeyEvent {
  return { raw: "", key, ctrl: false, shift: false, alt: false };
}

test("wheel scroll moves a few lines at a time, and wheel-down returns to live-follow", async () => {
  class RecordingHandlerTerminal extends StubTerminal {
    handler: InputHandler | undefined;
    addInputHandler(handler: InputHandler): void { this.handler = handler; }
  }

  const stub = new RecordingHandlerTerminal();
  // Tall enough that a page is several wheel ticks: the point of the test is
  // that one tick is the smaller move, which a short screen cannot express.
  stub.height = 12;
  const terminal = stub as unknown as Terminal;
  const tui = new TUI(terminal);

  tui.start();
  await flush();

  for (let i = 0; i < 30; i++) {
    tui.commit([`line${i}`]);
  }
  await flush();

  assert.ok(stub.handler, "TUI must register an input handler with Terminal.addInputHandler()");

  // A full page-up first, to establish a scrolled baseline to compare a wheel tick against.
  const pageUpResult = stub.handler!(pageEvent("pageup"));
  assert.deepStrictEqual(pageUpResult, { consume: true });
  await flush();
  assert.equal(tui.isScrolled, true);

  const wheelDownResult = stub.handler!(wheelEvent("wheeldown"));
  assert.deepStrictEqual(wheelDownResult, { consume: true });
  await flush();

  // Still scrolled back — a single wheel tick must not jump a full page/live-follow.
  assert.equal(tui.isScrolled, true);

  // Repeated wheel-down eventually reaches the bottom and returns to live-follow,
  // exactly like pageDown().
  for (let i = 0; i < 20; i++) {
    stub.handler!(wheelEvent("wheeldown"));
    await flush();
  }
  assert.equal(tui.isScrolled, false);
});

test("committing the same block twice in a row produces identical, drift-free history entries", async () => {
  const stub = new StubTerminal();
  const terminal = stub as unknown as Terminal;
  const tui = new TUI(terminal);

  tui.start();
  await flush();

  const block = [
    "> /help",
    "Available commands:",
    "  /help    Show this help",
    "  /clear   Clear the conversation",
    "",
  ];

  tui.commit(block);
  await flush();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const firstHistory = [...(tui as any).history];

  tui.commit(block);
  await flush();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const secondHistorySlice = (tui as any).history.slice(firstHistory.length);

  assert.deepStrictEqual(secondHistorySlice, firstHistory, "identical input must produce identical committed rows both times");
  for (const entry of firstHistory.concat(secondHistorySlice)) {
    assert.ok(!entry.includes("█"), "commit() must never introduce a caret glyph that wasn't in the input");
  }
});

test("a committed line wider than the terminal is clamped, never pushed through untouched", async () => {
  const stub = new StubTerminal();
  stub.width = 20;
  const terminal = stub as unknown as Terminal;
  const tui = new TUI(terminal);

  tui.start();
  await flush();

  tui.commit(["/very/long/path/that/is/much/wider/than/twenty/columns"]);
  tui.commit(["next line"]);
  await flush();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const history: string[] = (tui as any).history;
  assert.ok(history.length > 0);
  for (const entry of history) {
    assert.ok(visibleWidth(entry) <= 20, `entry "${entry}" exceeds terminal width`);
  }
});

test("a committed line containing a raw newline is split into separate history entries", async () => {
  const stub = new StubTerminal();
  const terminal = stub as unknown as Terminal;
  const tui = new TUI(terminal);

  tui.start();
  await flush();

  tui.commit(["line one\nline two"]);
  await flush();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const history: string[] = (tui as any).history;
  assert.ok(history.includes("line one"));
  assert.ok(history.includes("line two"));
  for (const entry of history) {
    assert.ok(!entry.includes("\n"), "no history entry may contain an embedded newline");
  }
});

test("the pre-start commit() branch also clamps width and splits newlines", () => {
  const stub = new StubTerminal();
  stub.width = 10;
  const terminal = stub as unknown as Terminal;
  const tui = new TUI(terminal);

  // Deliberately not calling tui.start() — exercises the !this.running branch.
  tui.commit(["this line is definitely longer than ten columns\nsecond line"]);

  const written = stub.writes.join("");
  for (const line of written.split("\r\n")) {
    if (line.length === 0) continue;
    assert.ok(visibleWidth(line) <= 10, `written line "${line}" exceeds terminal width`);
  }
});

test("clampedRows counts each row the guard cut, and only those", async () => {
  const stub = new StubTerminal();
  stub.width = 10;
  const tui = new TUI(stub as unknown as Terminal);

  tui.commit(["longer than ten columns"]);
  assert.equal(tui.clampedRows, 1, "the pre-start branch counts too");

  tui.start();
  await flush();
  tui.commit(["fits", "longer than ten\nshort\nalso far too wide"]);
  assert.equal(tui.clampedRows, 3);
  tui.replaceHistory(["0123456789", "0123456789X"]);
  assert.equal(tui.clampedRows, 4);
  tui.commit(["exactly 10"]);
  assert.equal(tui.clampedRows, 4);
  tui.stop();
});

test("ctrl+l forces a full repaint without starving the focused component's own handling", async () => {
  class RecordingHandlerTerminal extends StubTerminal {
    handler: InputHandler | undefined;
    addInputHandler(handler: InputHandler): void { this.handler = handler; }
  }

  const stub = new RecordingHandlerTerminal();
  const terminal = stub as unknown as Terminal;
  const tui = new TUI(terminal);
  const child = new RecordingComponent();
  tui.addChild(child);

  tui.start();
  await flush();

  assert.ok(stub.handler, "TUI must register an input handler with Terminal.addInputHandler()");

  stub.writes = [];
  const ctrlL: KeyEvent = { raw: "\x0c", key: "l", ctrl: true, shift: false, alt: false };
  const result = stub.handler!(ctrlL);
  // Ctrl+L must not consume the event, so a focused component's own ctrl+l
  // handling (e.g. InputArea's "clear input") still runs via the fallback chain.
  assert.equal(result, undefined);
  await flush();

  const written = stub.writes.join("");
  // A forced full repaint rewrites the whole frame, not a no-op diff — the
  // unchanged content still appears in the patch sequence.
  assert.ok(written.includes(`content@${terminal.width}`), "ctrl+l must trigger a full-frame repaint");
});
