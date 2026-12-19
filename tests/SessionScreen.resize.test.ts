// A session's transcript is laid out again when the terminal's width settles at
// a new value: wider uses the width, narrower wraps rather than cuts, and the
// view keeps its place.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { TUI, RESIZE_SETTLE_MS, stripAnsi, visibleWidth } from "../src/tui/index.js";
import type { Terminal } from "../src/tui/terminal.js";
import type { DisplayItem, Message } from "../src/state.js";

class StubTerminal {
  width = 60;
  height = 24;
  onResize?: () => void;
  write(): void {}
  start(onResize: () => void): void { this.onResize = onResize; }
  stop(): void {}
  addInputHandler(): void {}
}

const CAPSULE = { name: "local/stub", version: "1.0.0", sessionId: "0123456789abcdef", pid: 4242 };

const flush = () => new Promise<void>((resolve) => setTimeout(() => setImmediate(resolve), 0));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const settle = () => sleep(RESIZE_SETTLE_MS + 50);

const WORDS = ["terminal", "width", "a", "transcript", "reflows", "when", "the", "window", "edge", "moves", "of", "nexus", "capsule", "scrollback", "is", "laid", "out", "again"];

/** Plain text of `length` characters or a little over, made of varied words. */
function prose(length: number, seed = 0): string {
  const out: string[] = [];
  let n = 0;
  for (let i = seed; n < length; i++) {
    const w = WORDS[(i * 7) % WORDS.length];
    out.push(w);
    n += w.length + 1;
  }
  return out.join(" ");
}

const squash = (s: string) => s.replace(/[\s›]/g, "");

let ids = 0;
function userMessage(text: string): Message {
  return { id: `m${ids++}`, role: "user", text };
}

function setup(opts: { width?: number; height?: number; beforeScreen?: (tui: TUI) => void } = {}) {
  const stub = new StubTerminal();
  stub.width = opts.width ?? 60;
  stub.height = opts.height ?? 24;
  const tui = new TUI(stub as unknown as Terminal);
  tui.start();
  opts.beforeScreen?.(tui);
  const screen = new SessionScreen(tui, "/tmp", { kind: "remote" });
  tui.addChild(screen);
  tui.onWidthChange = () => screen.reflow();
  screen.setCapsule(CAPSULE as never);
  const resize = (w: number, h = stub.height) => {
    stub.width = w;
    stub.height = h;
    stub.onResize!();
  };
  const entryStarts = () => (screen as unknown as { entryStarts: number[] }).entryStarts;
  /** Rows of entry `i`, as committed. */
  const entryRows = (i: number) => {
    const starts = entryStarts();
    return tui.historyRows(starts[i], starts[i + 1] ?? tui.historyLength);
  };
  /** The entry whose rows include history row `row`. */
  const entryAt = (row: number) => {
    const starts = entryStarts();
    let k = -1;
    for (let i = 0; i < starts.length; i++) if (starts[i] <= row) k = i;
    return k;
  };
  const done = () => {
    screen.stopTimers();
    tui.stop();
  };
  return { stub, tui, screen, resize, entryStarts, entryRows, entryAt, done };
}

/** The user message's own bar: every row but the blank separator under it. */
const barRows = (rows: string[]) => rows.filter((r) => r !== "");

describe("S3: a long prompt follows the width", () => {
  test("wider uses the width, narrower wraps, and no word is lost", async () => {
    const { tui, screen, resize, entryRows, done } = setup();
    try {
      const text = prose(400);
      screen.addSettledMessage(userMessage(text));
      await flush();

      const at60 = barRows(entryRows(1));
      assert.ok(at60.every((r) => visibleWidth(r) === 60));
      assert.equal(squash(at60.map(stripAnsi).join("")), squash(text));

      resize(120);
      await settle();
      const at120 = barRows(entryRows(1));
      assert.ok(at120.every((r) => visibleWidth(r) === 120), "the bar spans the new width");
      assert.ok(at120.length < at60.length, `fewer rows at 120 (${at120.length}) than at 60 (${at60.length})`);
      assert.equal(squash(at120.map(stripAnsi).join("")), squash(text));

      resize(40);
      await settle();
      for (const row of tui.historyRows()) assert.ok(visibleWidth(row) <= 40, `history row ${visibleWidth(row)} wide`);
      const at40 = barRows(entryRows(1));
      assert.ok(at40.length > at60.length);
      assert.equal(squash(at40.map(stripAnsi).join("")), squash(text));
    } finally {
      done();
    }
  });
});

describe("S4/S5: the view keeps its place", () => {
  function thirty(screen: SessionScreen): void {
    for (let i = 0; i < 30; i++) screen.addSettledMessage(userMessage(prose(80 + ((i * 137) % 520), i)));
  }

  test("scrolled back ten rows, the entry at the top stays at the top", async () => {
    const { tui, screen, resize, entryAt, done } = setup();
    try {
      thirty(screen);
      await flush();
      (tui as unknown as { scrollTop: number }).scrollTop = tui.historyLength - 23 - 10;
      tui.requestRender();
      await flush();
      const k = entryAt(tui.historyRowAt(0)!);
      assert.ok(k > 0);

      for (const width of [120, 40]) {
        resize(width);
        await settle();
        assert.ok(tui.isScrolled, `still scrolled at ${width}`);
        assert.equal(entryAt(tui.historyRowAt(0)!), k, `entry ${k} at the top at ${width}`);
      }
    } finally {
      done();
    }
  });

  test("with an entry's first row at the top, that exact row stays at the top", async () => {
    const { tui, screen, resize, entryStarts, done } = setup();
    try {
      thirty(screen);
      await flush();
      const k = 12;
      (tui as unknown as { scrollTop: number }).scrollTop = entryStarts()[k];
      tui.requestRender();
      await flush();
      assert.equal(tui.historyRowAt(0), entryStarts()[k]);

      for (const width of [120, 40]) {
        resize(width);
        await settle();
        assert.ok(tui.isScrolled);
        assert.equal(tui.historyRowAt(0), entryStarts()[k], `entry ${k}'s first row at the top at ${width}`);
      }
    } finally {
      done();
    }
  });

  test("S5: following the live end, the view still follows it", async () => {
    const { tui, screen, resize, entryRows, done } = setup();
    try {
      thirty(screen);
      await flush();
      for (const width of [120, 40]) {
        resize(width);
        await settle();
        assert.equal(tui.isScrolled, false, `live at ${width}`);
        const last = entryRows(30);
        assert.deepEqual(tui.historyRows(tui.historyLength - last.length), last);
        assert.equal(last.length > 0, true);
        assert.ok(squash(stripAnsi(last.join(""))).startsWith(squash(prose(80 + ((29 * 137) % 520), 29)).slice(0, 20)));
      }
    } finally {
      done();
    }
  });
});

describe("S6: nothing is laid out again without a width change", () => {
  test("no resize, an unchanged size, and a height alone replace nothing", async () => {
    const { tui, screen, resize, done } = setup();
    try {
      screen.addSettledMessage(userMessage(prose(200)));
      await flush();
      let calls = 0;
      const original = tui.replaceHistory.bind(tui);
      tui.replaceHistory = (lines, mapRow) => { calls++; original(lines, mapRow); };

      await sleep(3 * RESIZE_SETTLE_MS);
      assert.equal(calls, 0, "no resize");
      resize(60, 24);
      await settle();
      assert.equal(calls, 0, "same size");
      resize(60, 30);
      await settle();
      assert.equal(calls, 0, "height only");

      resize(70, 30);
      await settle();
      assert.equal(calls, 1, "a real width change does lay it out, once");
    } finally {
      done();
    }
  });
});

describe("S7: rows committed above the session survive, and folds still open", () => {
  const NOTICE = "Continuing a conversation a plain mur run started under /p/workdir now";

  test("a launch notice rewraps above the header and a fold line still opens", async () => {
    const { tui, screen, resize, done } = setup({
      width: 80,
      beforeScreen: (t) => t.commit([`\x1b[2m${NOTICE}\x1b[0m`]),
    });
    try {
      assert.equal(NOTICE.length, 70);
      screen.setConfig({ ...DEFAULT_CONFIG, thinkingLayout: "linear" });
      const items: DisplayItem[] = [
        { kind: "tool", source: "shell", summary: "$ ls -la\nfile.txt", fenceSource: undefined, outcome: undefined },
        { kind: "tool", source: "shell", summary: "$ wc -l fib.py\n59 fib.py", fenceSource: undefined, outcome: undefined },
        { kind: "text", content: "The script has 59 lines.", complete: true },
      ];
      screen.addSettledMessage({ id: "a1", role: "agent", taskId: "t1" as never, finalState: "completed", items });
      await flush();

      resize(40);
      await settle();

      const rows = tui.historyRows().map(stripAnsi);
      const header = rows.findIndex((r) => r.startsWith("╭"));
      assert.ok(header > 0);
      const above = rows.slice(0, header);
      assert.ok(tui.historyRows(0, header).every((r) => visibleWidth(r) <= 40));
      assert.equal(squash(above.join(" ")), squash(NOTICE), "every word of the notice, above the header");

      const foldRow = rows.findIndex((r) => r.includes("Ran 2 shell commands"));
      assert.ok(foldRow > header);
      assert.equal(screen.toggleFoldAt(foldRow), true);
      await flush();
      const opened = tui.historyRows().map(stripAnsi);
      assert.ok(opened.some((r) => r.includes("ls -la")), "the run opened");
      assert.equal(squash(opened.slice(0, header).join(" ")), squash(NOTICE), "the notice is still there");
    } finally {
      done();
    }
  });
});
