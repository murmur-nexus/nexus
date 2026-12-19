// A left click that selected nothing, on a live row, goes to the child that
// drew that row. History clicks, drags, the wheel and other buttons are as before.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Component } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi } from "../src/tui/utils.js";

class StubTerminal {
  width = 40;
  height = 6;
  writes: string[] = [];
  handler: InputHandler | undefined;
  write(data: string): void { this.writes.push(data); }
  start(_onResize: () => void): void {}
  stop(): void {}
  addInputHandler(handler: InputHandler): void { this.handler = handler; }
}

// Renders run on setImmediate, which a top-level setTimeout(0) may beat.
const flush = () => new Promise((resolve) => setTimeout(() => setImmediate(resolve), 0));

/** An SGR report as a terminal sends it under 1002+1006. Coordinates are 0-based here, 1-based on the wire. */
function mouse(cb: number, col: number, row: number, terminator: "M" | "m"): string {
  return `\x1b[<${cb};${col + 1};${row + 1}${terminator}`;
}

function copied(stub: StubTerminal): string | null {
  const hit = stub.writes.map((w) => /\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/.exec(w)).filter(Boolean).pop();
  return hit ? Buffer.from(hit[1], "base64").toString("utf8") : null;
}

// Content rows 0–4, status row 5. Live rows a0, b0, b1 sit on rows 2, 3, 4.
async function setup() {
  const stub = new StubTerminal();
  const tui = new TUI(stub as unknown as Terminal);
  const clicks: [number, number][] = [];
  const a: Component = { render: () => ["a0"] };
  const b: Component = {
    render: () => ["b0", "b1"],
    handleClick: (x, row) => { clicks.push([x, row]); return true; },
  };
  tui.addChild(a);
  tui.addChild(b);
  tui.start();
  tui.requestRender();
  await flush();
  const send = (raw: string) => stub.handler!(parseKey(raw));
  const click = async (x: number, y: number, cb = 0) => {
    send(mouse(cb, x, y, "M"));
    send(mouse(cb, x, y, "m"));
    await flush();
  };
  return { stub, tui, clicks, send, click };
}

describe("S7: a click on a live row goes to the child that drew it", () => {
  test("(a) b1 at (5, 4) → B.handleClick(5, 1)", async () => {
    const { clicks, click } = await setup();
    await click(5, 4);
    assert.deepEqual(clicks, [[5, 1]]);
  });

  test("(b) b0 at (1, 3) → B.handleClick(1, 0)", async () => {
    const { clicks, click } = await setup();
    await click(1, 3);
    assert.deepEqual(clicks, [[1, 0]]);
  });

  test("(c) a child with no handleClick takes nothing, and nothing throws", async () => {
    const { clicks, click } = await setup();
    await click(1, 2);
    assert.deepEqual(clicks, []);
  });

  test("(d) blank padding and the status row go nowhere", async () => {
    const { clicks, click } = await setup();
    await click(1, 1);
    await click(1, 5);
    assert.deepEqual(clicks, []);
  });

  test("(e) a drag still copies and shows the notice, and is not a click", async () => {
    const { stub, clicks, send } = await setup();
    send(mouse(0, 0, 3, "M"));
    send(mouse(32, 2, 3, "M"));
    send(mouse(0, 2, 3, "m"));
    await flush();
    assert.deepEqual(clicks, []);
    assert.equal(copied(stub), "b0");
    assert.match(stripAnsi(stub.writes.join("")), /copied 1 line to the clipboard/);
  });

  test("(f) the right button is not a click", async () => {
    const { clicks, click } = await setup();
    await click(5, 4, 2);
    assert.deepEqual(clicks, []);
  });

  test("(g) a wheel tick is not a click", async () => {
    const { clicks, send } = await setup();
    send("\x1b[<64;6;5M");
    await flush();
    assert.deepEqual(clicks, []);
  });

  test("(h) scrolled back, the row under the click is history and goes to onRowClick", async () => {
    const { tui, clicks, click } = await setup();
    const rows: number[] = [];
    tui.onRowClick = (row) => { rows.push(row); return true; };
    tui.commit(Array.from({ length: 10 }, (_, i) => `h${i}`));
    await flush();
    tui.pageUp();
    await flush();
    const expected = tui.historyRowAt(4);
    assert.notEqual(expected, null);
    await click(1, 4);
    assert.deepEqual(rows, [expected]);
    assert.deepEqual(clicks, []);
  });

  test("focus returns what setFocus last set", async () => {
    const { tui } = await setup();
    assert.equal(tui.focus, null);
    const f = { focused: false, render: () => [], handleInput: () => {} };
    tui.setFocus(f);
    assert.equal(tui.focus, f);
    tui.setFocus(null);
    assert.equal(tui.focus, null);
  });
});
