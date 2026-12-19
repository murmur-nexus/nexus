// Scrolled back, a frame renders no child: a wheel tick costs a slice of
// history, however much of it there is and however heavy the live tree.

import { test } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Component } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import type { KeyEvent } from "../src/tui/keys.js";
import { MAX_HISTORY_ROWS } from "../src/tui/screen.js";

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

class CountingChild implements Component {
  renders = 0;
  render(): string[] {
    this.renders++;
    return ["live one", "live two"];
  }
}

function wheel(key: "wheelup" | "wheeldown"): KeyEvent {
  return { raw: "", key, ctrl: false, shift: false, alt: false };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("wheel ticks while scrolled back render no child, and returning to live renders it again", async () => {
  const stub = new StubTerminal();
  const tui = new TUI(stub as unknown as Terminal);
  const child = new CountingChild();
  tui.addChild(child);
  tui.start();
  await flush();

  tui.commit(Array.from({ length: 20_000 }, (_, i) => `history row ${i}`));
  await flush();
  assert.equal(tui.historyLength, MAX_HISTORY_ROWS);

  stub.handler!(wheel("wheelup"));
  await flush();
  assert.equal(tui.isScrolled, true);
  const rendersWhenScrolled = child.renders;

  for (let i = 0; i < 6; i++) {
    stub.handler!(wheel("wheelup"));
    await flush();
  }
  assert.equal(child.renders, rendersWhenScrolled, "a scrolled frame must not render children");

  const top = tui.historyRowAt(0);
  assert.notEqual(top, null);
  const firstRow = tui.historyRows(top!, top! + 1)[0];
  assert.ok(stub.writes.at(-1)!.includes(firstRow), `last write shows ${firstRow}`);

  for (let i = 0; i < 100 && tui.isScrolled; i++) {
    stub.handler!(wheel("wheeldown"));
    await flush();
  }
  assert.equal(tui.isScrolled, false);
  assert.ok(child.renders > rendersWhenScrolled, "back at the live end, children render again");
  assert.ok(stub.writes.at(-1)!.includes("live two"));
});
