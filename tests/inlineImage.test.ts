// S6: the kitty and iTerm2 encoders, tmux wrapping and the cell fit; and the TUI hook that
// places one image after a frame.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  KITTY_CHUNK_BYTES,
  fitImageCells,
  itermImageSequence,
  kittyDeleteSequence,
  kittyImageChunks,
  wrapForTmux,
} from "../src/tui/inlineImage.js";
import { TUI } from "../src/tui/tui.js";
import type { Terminal } from "../src/tui/terminal.js";

const ESC = "\x1b";

test("kitty: chunks of at most 4096 base64 bytes; first carries the control data and m=1, last m=0", () => {
  const png = Uint8Array.from({ length: 10_000 }, (_, i) => i % 251);
  const chunks = kittyImageChunks(png, { id: 7, cols: 40, rows: 12 });
  assert.ok(chunks.length >= 3);
  const payloads = chunks.map((c) => {
    const m = /^\x1b_G([^;]*);([^\x1b]*)\x1b\\$/.exec(c);
    assert.ok(m, JSON.stringify(c.slice(0, 40)));
    return { control: m[1], data: m[2] };
  });
  assert.equal(payloads[0].control, "a=T,f=100,i=7,c=40,r=12,q=2,m=1");
  for (const middle of payloads.slice(1, -1)) assert.equal(middle.control, "m=1");
  assert.equal(payloads.at(-1)!.control, "m=0");
  for (const p of payloads) assert.ok(p.data.length <= KITTY_CHUNK_BYTES);
  assert.deepEqual(Buffer.from(payloads.map((p) => p.data).join(""), "base64"), Buffer.from(png));
});

test("kitty: a single chunk carries m=0 directly", () => {
  const chunks = kittyImageChunks(Uint8Array.of(1, 2, 3), { id: 1, cols: 2, rows: 1 });
  assert.deepEqual(chunks, [`${ESC}_Ga=T,f=100,i=1,c=2,r=1,q=2,m=0;AQID${ESC}\\`]);
});

test("kitty: the delete sequence", () => {
  assert.equal(kittyDeleteSequence(42), `${ESC}_Ga=d,d=I,i=42${ESC}\\`);
});

test("iTerm2: the exact inline-image form", () => {
  assert.equal(
    itermImageSequence(Uint8Array.of(1, 2, 3), { cols: 10, rows: 4 }),
    `${ESC}]1337;File=inline=1;size=3;width=10;height=4;preserveAspectRatio=1:AQID\x07`,
  );
});

test("tmux: every ESC doubled, one wrap per kitty chunk", () => {
  assert.equal(wrapForTmux(`${ESC}_Gm=0;AA${ESC}\\`), `${ESC}Ptmux;${ESC}${ESC}_Gm=0;AA${ESC}${ESC}\\${ESC}\\`);
  const chunks = kittyImageChunks(new Uint8Array(8000), { id: 2, cols: 4, rows: 2 }).map(wrapForTmux);
  for (const c of chunks) {
    assert.ok(c.startsWith(`${ESC}Ptmux;`) && c.endsWith(`${ESC}\\`));
    assert.equal(c.split(`${ESC}Ptmux;`).length, 2, "one wrap per chunk");
  }
});

test("fit: keeps the aspect within a cell, stays inside the area, never above 1:1 pixels", () => {
  const cell = { width: 10, height: 20 };
  // 1440x900 into 100x40 cells (1000x800 px): width binds at 1000 px -> 100 cols, 625 px -> 31 rows.
  const big = fitImageCells({ widthPx: 1440, heightPx: 900 }, { cols: 100, rows: 40 }, cell);
  assert.ok(big.cols <= 100 && big.rows <= 40);
  const aspect = 1440 / 900;
  assert.ok(Math.abs((big.cols * cell.width) / (big.rows * cell.height) - aspect) * big.rows * cell.height <= cell.width + cell.height);
  // A small image is not blown up.
  assert.deepEqual(fitImageCells({ widthPx: 50, heightPx: 40 }, { cols: 100, rows: 40 }, cell), { cols: 5, rows: 2 });
  // A tall image binds on rows.
  const tall = fitImageCells({ widthPx: 400, heightPx: 4000 }, { cols: 100, rows: 30 }, cell);
  assert.equal(tall.rows, 30);
  assert.ok(tall.cols <= 100);
  // Without a reported cell, 1 wide : 2 high.
  const square = fitImageCells({ widthPx: 4000, heightPx: 4000 }, { cols: 80, rows: 20 });
  assert.equal(square.rows, 20);
  assert.equal(square.cols, 40);
  // Never below one cell.
  assert.deepEqual(fitImageCells({ widthPx: 1, heightPx: 1 }, { cols: 0, rows: 0 }), { cols: 1, rows: 1 });
});

// The TUI hook that places one image after a frame is flushed.

class HookTerminal {
  width = 40;
  height = 10;
  writes: string[] = [];
  write(data: string): void { this.writes.push(data); }
  start(): void {}
  stop(): void {}
  addInputHandler(): void {}
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test("TUI image hook: written after a flush, again after a full repaint, never on an ordinary frame", async () => {
  const term = new HookTerminal();
  const tui = new TUI(term as unknown as Terminal);
  let text = "a";
  tui.addChild({ render: () => [text] });
  tui.start();
  await tick();
  let refreshes = 0;
  tui.refreshTmux = () => { refreshes++; };
  const draws = () => term.writes.filter((w) => w.includes("DRAW")).length;

  tui.showImage({ key: "k1", row: 2, col: 3, draw: ["DRAW"], erase: "ERASE", tmux: true });
  await tick();
  assert.equal(draws(), 1);
  assert.ok(term.writes.some((w) => w === "\x1b[3;4HDRAW"), "cursor-positioned at the cell");
  text = "b";
  tui.requestRender();
  await tick();
  assert.equal(draws(), 1, "an ordinary frame does not write it again");
  tui.showImage({ key: "k1", row: 2, col: 3, draw: ["DRAW"], erase: "ERASE", tmux: true });
  await tick();
  assert.equal(draws(), 1, "the same placement is not written again");
  tui.requestRender(true);
  await tick();
  assert.equal(draws(), 2, "a full repaint writes it again");

  tui.pageUp();
  assert.equal(tui.isScrolled, false, "scrolling does nothing while an image is placed");

  const mark = term.writes.length;
  tui.clearImage();
  await tick();
  const after = term.writes.slice(mark);
  assert.equal(after[0], "ERASE", "the erase first");
  assert.equal([...after[1].matchAll(/\x1b\[(\d+);1H/g)].length, term.height, "then every row");
  assert.equal(refreshes, 1, "then tmux redraws its client");
  assert.equal(tui.imageShown, false);
  tui.stop();
});
