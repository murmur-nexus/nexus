// A resize repaints the whole screen at once, every time, and tells the owner of
// scrollback once the width has settled — so a window edge being dragged never
// tears the screen, and history is laid out again once rather than per event.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { TUI, RESIZE_SETTLE_MS } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi, visibleWidth } from "../src/tui/utils.js";

class StubTerminal {
  width = 60;
  height = 24;
  writes: string[] = [];
  onResize?: () => void;
  handler: InputHandler | undefined;
  write(data: string): void { this.writes.push(data); }
  start(onResize: () => void): void { this.onResize = onResize; }
  stop(): void {}
  addInputHandler(handler: InputHandler): void { this.handler = handler; }
}

const flush = () => new Promise<void>((resolve) => setTimeout(() => setImmediate(resolve), 0));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const settle = () => sleep(RESIZE_SETTLE_MS + 50);

async function started(width = 60, height = 24) {
  const stub = new StubTerminal();
  stub.width = width;
  stub.height = height;
  const tui = new TUI(stub as unknown as Terminal);
  const widths: number[] = [];
  tui.onWidthChange = (w) => widths.push(w);
  tui.start();
  await flush();
  const resize = (w: number, h = stub.height) => {
    stub.width = w;
    stub.height = h;
    stub.onResize!();
  };
  return { stub, tui, widths, resize };
}

/** The rows a patch writes, keyed by 1-based screen row. */
function patchRows(patch: string): Map<number, string> {
  const rows = new Map<number, string>();
  const body = patch.replace("\x1b[?2026h", "").replace("\x1b[?2026l", "");
  for (const part of body.split(/(?=\x1b\[\d+;1H)/)) {
    const m = /^\x1b\[(\d+);1H\x1b\[2K([\s\S]*)$/.exec(part);
    if (m) rows.set(Number(m[1]), m[2]);
  }
  return rows;
}

describe("S1: a burst of resizes", () => {
  test("repaints every row at each event and announces the settled width once", async () => {
    const { stub, tui, widths, resize } = await started();
    try {
      for (let w = 70; w <= 120; w += 10) {
        stub.writes = [];
        resize(w);
        await flush();
        assert.equal(stub.writes.length, 1, `one write for the resize to ${w}`);
        const patch = stub.writes[0];
        assert.ok(patch.startsWith("\x1b[?2026h") && patch.endsWith("\x1b[?2026l"), "one synchronized-update block");
        assert.equal(patch.split("\x1b[?2026h").length, 2, "exactly one block");
        assert.deepEqual([...patchRows(patch).keys()], Array.from({ length: 24 }, (_, i) => i + 1));
        await sleep(10);
      }
      assert.deepEqual(widths, [], "nothing announced while the burst runs");
      await settle();
      assert.deepEqual(widths, [120]);
    } finally {
      tui.stop();
    }
  });
});

describe("S2: no width change, no announcement", () => {
  test("with no resize at all", async () => {
    const { tui, widths } = await started();
    try {
      tui.commit(["a row"]);
      await settle();
      assert.deepEqual(widths, []);
    } finally {
      tui.stop();
    }
  });

  test("when only the height changes", async () => {
    const { tui, widths, resize } = await started();
    try {
      resize(60, 30);
      await settle();
      assert.deepEqual(widths, []);
    } finally {
      tui.stop();
    }
  });

  test("when a burst ends at the width it started at", async () => {
    const { tui, widths, resize } = await started();
    try {
      resize(90);
      await sleep(10);
      resize(60);
      await settle();
      assert.deepEqual(widths, []);
    } finally {
      tui.stop();
    }
  });

  test("a resize after stop() does nothing", async () => {
    const { stub, tui, widths, resize } = await started();
    tui.stop();
    stub.writes = [];
    resize(100);
    await settle();
    assert.deepEqual(widths, []);
    assert.deepEqual(stub.writes, []);
  });

  test("the settle timer does not hold the process open", async () => {
    const { tui, resize } = await started();
    try {
      resize(100);
      const timer = (tui as unknown as { resizeTimer: NodeJS.Timeout | null }).resizeTimer;
      assert.ok(timer);
      assert.equal(timer.hasRef(), false);
    } finally {
      tui.stop();
    }
    assert.equal((tui as unknown as { resizeTimer: unknown }).resizeTimer, null, "stop() clears it");
  });
});

describe("S2b: what a resize does to what is already there", () => {
  test("after narrowing with no owner, no written row is wider than the screen", async () => {
    const { stub, tui, resize } = await started();
    try {
      tui.commit([`\x1b[2m${"x".repeat(58)}\x1b[0m`, "y".repeat(60)]);
      await flush();
      stub.writes = [];
      resize(30);
      await flush();
      const rows = patchRows(stub.writes.join(""));
      assert.equal(rows.size, 24);
      for (const [y, row] of rows) {
        assert.ok(visibleWidth(stripAnsi(row)) <= 30, `row ${y} is ${visibleWidth(stripAnsi(row))} wide`);
      }
      assert.equal(visibleWidth(tui.historyRows()[1]), 60, "history itself is untouched");
    } finally {
      tui.stop();
    }
  });

  test("a selection made before a resize is gone after it", async () => {
    const { stub, tui, resize } = await started(40, 6);
    try {
      tui.commit(["first committed line", "second committed line"]);
      await flush();
      stub.handler!(parseKey("\x1b[<0;3;4M")); // press
      stub.handler!(parseKey("\x1b[<32;10;5M")); // drag, not released
      await flush();
      assert.notEqual(tui.selectedText(), "");
      resize(50);
      await flush();
      assert.equal(tui.selectedText(), "");
      assert.ok(!stub.writes.at(-1)!.includes("\x1b[7m"), "the repaint draws no selection");
    } finally {
      tui.stop();
    }
  });

  test("replaceHistory with a mapper moves a scrolled view to the mapped row", async () => {
    const { tui } = await started(60, 11);
    try {
      tui.commit(Array.from({ length: 100 }, (_, i) => `row ${i}`));
      tui.pageUp(); // contentHeight 10: from 90 back a page of 9 → 81
      await flush();
      const top = tui.historyRowAt(0)!;
      assert.equal(top, 81);
      tui.replaceHistory(Array.from({ length: 200 }, (_, i) => `half ${i}`), (row) => row * 2);
      await flush();
      assert.ok(tui.isScrolled);
      assert.equal(tui.historyRowAt(0), 162);

      // Mapped past the end, it is clamped to the last full page.
      tui.replaceHistory(Array.from({ length: 50 }, (_, i) => `short ${i}`), () => 1000);
      await flush();
      assert.ok(tui.isScrolled);
      assert.equal(tui.historyRowAt(0), 40);
    } finally {
      tui.stop();
    }
  });

  test("replaceHistory with a mapper leaves a live view live", async () => {
    const { tui } = await started(60, 11);
    try {
      tui.commit(Array.from({ length: 100 }, (_, i) => `row ${i}`));
      await flush();
      let called = false;
      tui.replaceHistory(Array.from({ length: 200 }, (_, i) => `half ${i}`), (row) => { called = true; return row; });
      await flush();
      assert.equal(tui.isScrolled, false);
      assert.equal(called, false);
      assert.equal(tui.historyRowAt(9), 199);
    } finally {
      tui.stop();
    }
  });

  test("historyRows returns a copy", async () => {
    const { tui } = await started();
    try {
      tui.commit(["a", "b", "c"]);
      const rows = tui.historyRows(1);
      assert.deepEqual(rows, ["b", "c"]);
      rows[0] = "changed";
      assert.deepEqual(tui.historyRows(0, 2), ["a", "b"]);
    } finally {
      tui.stop();
    }
  });
});
