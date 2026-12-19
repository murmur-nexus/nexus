// Mouse reporting is on so the wheel is readable, which means the terminal has
// handed drag-to-select over to this process. These cover nexus doing that job
// itself: painting the selection, and putting it on the clipboard via OSC 52.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi, contentStartColumn } from "../src/tui/utils.js";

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

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** An SGR report as a terminal sends it under 1002+1006. Coordinates are 1-based. */
function mouse(cb: number, col: number, row: number, terminator: "M" | "m"): string {
  return `\x1b[<${cb};${col + 1};${row + 1}${terminator}`;
}
const press   = (c: number, r: number) => mouse(0, c, r, "M");
const drag    = (c: number, r: number) => mouse(32, c, r, "M");
const release = (c: number, r: number) => mouse(0, c, r, "m");

async function tuiWithLines(lines: string[]) {
  const stub = new StubTerminal();
  const tui = new TUI(stub as unknown as Terminal);
  tui.start();
  await flush();
  tui.commit(lines);
  await flush();
  // composeFrame bottom-aligns into the content rows — the bottom screen row is
  // the reserved status line — and there are no live children here, so the
  // committed lines occupy the last rows of that content area.
  const rowOf = (i: number) => stub.height - 1 - lines.length + i;
  return { stub, tui, rowOf, send: (raw: string) => stub.handler!(parseKey(raw)) };
}

/** The base64 payload of the last OSC 52 write, decoded, or null if none. */
function copied(stub: StubTerminal): string | null {
  const hit = stub.writes.map((w) => /\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/.exec(w)).filter(Boolean).pop();
  return hit ? Buffer.from(hit[1], "base64").toString("utf8") : null;
}

describe("mouse selection", () => {
  test("SGR reports decode to press, drag and release with 0-based coordinates", () => {
    assert.deepEqual(parseKey(press(4, 2)).mouse, { kind: "press", button: 0, x: 4, y: 2 });
    assert.deepEqual(parseKey(drag(9, 3)).mouse, { kind: "drag", button: 0, x: 9, y: 3 });
    assert.deepEqual(parseKey(release(9, 3)).mouse, { kind: "release", button: 0, x: 9, y: 3 });
    // The wheel keeps its own key names and carries no button report.
    assert.equal(parseKey("\x1b[<64;1;1M").key, "wheelup");
    assert.equal(parseKey("\x1b[<64;1;1M").mouse, undefined);
  });

  test("a drag across one row copies exactly that span", async () => {
    const { stub, rowOf, send } = await tuiWithLines(["hello world"]);
    const row = rowOf(0);

    send(press(0, row));
    send(drag(5, row));
    send(release(5, row));
    await flush();

    assert.equal(copied(stub), "hello");
  });

  test("a drag across rows joins them with newlines", async () => {
    const { stub, rowOf, send } = await tuiWithLines(["first line", "second line"]);
    const row = rowOf(0);

    send(press(0, row));
    send(drag(6, row + 1));
    send(release(6, row + 1));
    await flush();

    assert.equal(copied(stub), "first line\nsecond");
  });

  test("the selected span is painted in reverse video", async () => {
    const { stub, rowOf, send } = await tuiWithLines(["hello world"]);
    const row = rowOf(0);

    send(press(0, row));
    send(drag(5, row));
    await flush();

    const painted = stub.writes.join("");
    assert.match(painted, /\x1b\[7mhello\x1b\[27m/);
  });

  test("a click that drags nowhere copies nothing and leaves no selection", async () => {
    const { stub, tui, rowOf, send } = await tuiWithLines(["hello world"]);
    const row = rowOf(0);

    send(press(3, row));
    send(release(3, row));
    await flush();

    assert.equal(copied(stub), null);
    assert.equal(tui.selectedText(), "");
  });

  test("a keystroke clears the selection, since the text under it can move", async () => {
    const { tui, rowOf, send } = await tuiWithLines(["hello world"]);
    const row = rowOf(0);

    send(press(0, row));
    send(drag(5, row));
    send(release(5, row));
    await flush();
    assert.equal(tui.selectedText(), "hello");

    send("a");
    await flush();
    assert.equal(tui.selectedText(), "", "typing drops the stale selection");
  });

  test("selection survives the wheel only by being dropped, not by pointing at new text", async () => {
    const { tui, rowOf, send } = await tuiWithLines(["hello world"]);
    const row = rowOf(0);

    send(press(0, row));
    send(drag(5, row));
    send(release(5, row));
    await flush();

    send("\x1b[<64;1;1M"); // wheel up
    await flush();
    assert.equal(tui.selectedText(), "");
  });

  test("trailing blank cells are trimmed rather than copied as spaces", async () => {
    const { stub, rowOf, send } = await tuiWithLines(["hi"]);
    const row = rowOf(0);

    send(press(0, row));
    send(drag(30, row));
    send(release(30, row));
    await flush();

    assert.equal(copied(stub), "hi");
  });

  test("a right-button drag is not a selection", async () => {
    const { stub, tui, rowOf, send } = await tuiWithLines(["hello world"]);
    const row = rowOf(0);

    send(mouse(2, 0, row, "M"));
    send(mouse(34, 5, row, "M"));
    send(mouse(2, 5, row, "m"));
    await flush();

    assert.equal(copied(stub), null);
    assert.equal(stripAnsi(tui.selectedText()), "");
  });
});

describe("a drag that reaches an edge scrolls the view under it", () => {
  // The stub terminal is 6 rows: 5 of content plus the reserved status row. With
  // 40 committed lines the live view shows line 35 to line 39 on screen rows 0-4,
  // so row 0 is the top edge and row 4 the bottom one.
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const scrollTopOf = (tui: TUI) => (tui as any).scrollTop as number | null;

  test("a drag to the top edge scrolls back at once, not after a tick", async () => {
    const { tui, send } = await tuiWithLines(lines);
    assert.equal(tui.isScrolled, false);

    send(press(20, 4));
    send(drag(0, 0));
    await flush();

    assert.equal(scrollTopOf(tui), 34);
  });

  test("the view keeps moving while the pointer is held still against the edge", async () => {
    const { tui, send } = await tuiWithLines(lines);

    send(press(20, 4));
    send(drag(0, 0));
    // A terminal reports motion only when the pointer changes cell, so holding
    // it here sends nothing further. Scrolling on regardless is the whole point.
    await sleep(250);

    const scrolled = scrollTopOf(tui);
    assert.ok(scrolled !== null && scrolled < 33, `expected several lines scrolled, got ${scrolled}`);
  });

  test("the selection grows by the rows that pass under the pointer", async () => {
    const { stub, send } = await tuiWithLines(lines);

    send(press(20, 4)); // the end of line 39, the last row of the live view
    send(drag(0, 0)); // the top edge: scrolls a line, putting line 39 off-screen
    send(release(0, 0));
    await flush();

    // Line 39 is no longer drawn anywhere, and is still part of the copy.
    assert.equal(copied(stub), "line 34\nline 35\nline 36\nline 37\nline 38\nline 39");
  });

  test("a drag to the bottom edge scrolls forward the same way", async () => {
    const { stub, tui, send } = await tuiWithLines(lines);
    tui.pageUp();
    await flush();
    assert.equal(scrollTopOf(tui), 31);

    send(press(0, 0)); // the start of line 31, at the top of the scrolled-back view
    send(drag(20, 4)); // the bottom edge
    send(release(20, 4));
    await flush();

    assert.equal(scrollTopOf(tui), 32);
    assert.equal(copied(stub), "line 31\nline 32\nline 33\nline 34\nline 35\nline 36");
  });

  test("releasing the button stops the scrolling", async () => {
    const { tui, send } = await tuiWithLines(lines);

    send(press(20, 4));
    send(drag(0, 0));
    send(release(0, 0));
    const atRelease = scrollTopOf(tui);
    await sleep(200);

    assert.equal(scrollTopOf(tui), atRelease);
  });

  test("moving back off the edge stops the scrolling", async () => {
    const { tui, send } = await tuiWithLines(lines);

    send(press(20, 4));
    send(drag(0, 0));
    send(drag(3, 2)); // back into the middle of the view
    const parked = scrollTopOf(tui);
    await sleep(200);

    assert.equal(scrollTopOf(tui), parked);
  });

  test("a drag at the top of a short session does not scroll blank padding into view", async () => {
    const { tui, send } = await tuiWithLines(["hello world"]);

    // Nothing is hidden above, so the edge has nothing to reveal and the view
    // must stay where it is rather than flipping out of live-follow.
    send(press(0, 0));
    send(drag(5, 0));
    await sleep(120);

    assert.equal(tui.isScrolled, false);
    assert.equal(scrollTopOf(tui), null);
  });
});

describe("sliceColumns", () => {
  test("slices by display column, not by string index", async () => {
    const { sliceColumns } = await import("../src/tui/utils.js");
    assert.equal(sliceColumns("hello world", 0, 5), "hello");
    assert.equal(sliceColumns("hello world", 6), "world");
    // ANSI is stripped, so a styled row selects the same columns as a plain one.
    assert.equal(sliceColumns("\x1b[1mhello\x1b[0m world", 0, 5), "hello");
    // A wide character occupies two cells.
    assert.equal(sliceColumns("日本語", 0, 2), "日");
    assert.equal(sliceColumns("日本語", 2, 4), "本");
  });
});

describe("the gutter is frame, not text", () => {
  test("a marker and its indent are not part of the content", () => {
    // Column 4: two of base indent, the marker, and the space after it.
    for (const row of ["  › hello", "  · ran: npm test", "  ● Fixed it.", "  ◉ completed", "  ⋯ thinking"]) {
      assert.equal(contentStartColumn(row), 4, `expected a 4-column gutter on ${JSON.stringify(row)}`);
    }
  });

  test("the fold line's +/- is a gutter too", () => {
    assert.equal(contentStartColumn("  + Worked for 4 seconds  [Thinking layout ➜ /config]"), 4);
    assert.equal(contentStartColumn("  - Worked for 4 seconds  [Thinking layout ➜ /config]"), 4);
  });

  test("text continuing under a marked row sheds the indent that lines it up", () => {
    // An answer's, a message's or a warning's rows after the first sit at column 4.
    assert.equal(contentStartColumn("    the answer goes on here"), 4);
  });

  test("indent past column 4 belongs to the content", () => {
    // A list item inside an answer: four columns of layout, then the list's own two.
    assert.equal(contentStartColumn("      • one"), 4);
  });

  test("a marker glyph that is text keeps its place", () => {
    // The `·` here is part of a heading, not a gutter marker.
    assert.equal(contentStartColumn("  Changes · 1 file"), 2);
  });

  test("a diff row sheds its line number and sign but keeps the code's own indent", async () => {
    const { sliceColumns } = await import("../src/tui/utils.js");
    const row = '   2-   return "hi " + name;';
    assert.equal(sliceColumns(row, contentStartColumn(row)), '  return "hi " + name;');
  });

  test("the capsule box sheds its border and marker", () => {
    assert.equal(contentStartColumn("│  ∞ coding-agent@v1.0.0"), 5);
    assert.equal(contentStartColumn("│  /test/workdir"), 3);
  });

  test("ANSI colouring does not shift where the content starts", () => {
    assert.equal(contentStartColumn("  \x1b[2m⋯ \x1b[0mthinking"), 4);
  });

  test("a drag from the far left copies the text without the marker", async () => {
    const { stub, rowOf, send } = await tuiWithLines(["  · ran: npm test"]);
    const row = rowOf(0);

    send(press(0, row));
    send(drag(30, row));
    send(release(30, row));
    await flush();

    assert.equal(copied(stub), "ran: npm test");
  });

  test("a multi-row drag copies each row's text, gutters excluded", async () => {
    const { stub, rowOf, send } = await tuiWithLines(["  · ran: npm test", "  ● Fixed the bug."]);
    const row = rowOf(0);

    send(press(0, row));
    send(drag(30, row + 1));
    send(release(30, row + 1));
    await flush();

    assert.equal(copied(stub), "ran: npm test\nFixed the bug.");
  });

  test("a selection entirely inside the gutter copies nothing", async () => {
    const { stub, tui, rowOf, send } = await tuiWithLines(["  · ran: npm test"]);
    const row = rowOf(0);

    send(press(0, row));
    send(drag(2, row));
    send(release(2, row));
    await flush();

    assert.equal(copied(stub), null);
    assert.equal(tui.selectedText(), "");
  });

  test("a copy reports how many lines it took", async () => {
    const { tui, rowOf, send } = await tuiWithLines(["  · one", "  · two"]);
    const row = rowOf(0);
    const reported: number[] = [];
    tui.onCopy = (n) => reported.push(n);

    send(press(0, row));
    send(drag(20, row + 1));
    send(release(20, row + 1));
    await flush();

    assert.deepEqual(reported, [2]);
  });
});

describe("the reserved status row", () => {
  test("the bottom screen row is not content, and is empty when there is nothing to say", async () => {
    const { stub, tui } = await tuiWithLines(["hello"]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const frame = (tui as any).previousFrame as string[];
    assert.equal(frame.length, stub.height);
    assert.equal(stripAnsi(frame[frame.length - 1]).trim(), "");
  });

  test("a copy is acknowledged there, wherever the view is scrolled to", async () => {
    const { stub, tui, rowOf, send } = await tuiWithLines(["hello world"]);
    const row = rowOf(0);

    send(press(0, row));
    send(drag(5, row));
    send(release(5, row));
    await flush();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const frame = (tui as any).previousFrame as string[];
    assert.match(stripAnsi(frame[frame.length - 1]), /copied 1 line to the clipboard/);
    assert.ok(stub.writes.length > 0);
  });

  test("a notice outranks the scroll indicator, which is standing information", async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    const { tui, send } = await tuiWithLines(lines);

    tui.pageUp();
    await flush();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const scrolled = (tui as any).previousFrame as string[];
    assert.match(stripAnsi(scrolled[scrolled.length - 1]), /lines hidden below/);

    tui.showNotice("  \x1b[2mtest notice\x1b[0m");
    await flush();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const noticed = (tui as any).previousFrame as string[];
    assert.match(stripAnsi(noticed[noticed.length - 1]), /test notice/);
    void send;
  });
});

describe("copying a code block", () => {
  // The command a capsule asked the developer to run, far wider than the terminal.
  const COMMAND = [
    `printf '%s\\n' '#!/bin/sh' 'exec "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --disable-gpu --no-first-run --no-default-browser-check "$@"' > /opt/homebrew/bin/chrome-headless`,
    "chmod +x /opt/homebrew/bin/chrome-headless",
  ].join("\n");

  /** The answer's rows as AgentTask lays them out: its marker, then a four-column indent. */
  async function answerRows(markdown: string) {
    const { renderMarkdown } = await import("../src/renderMarkdown.js");
    const stub = new StubTerminal();
    stub.height = 40;
    const rows = renderMarkdown(markdown, stub.width - 4).map((line, i) =>
      line === "" ? "" : i === 0 ? `  \x1b[32m◉\x1b[0m ${line}` : `    ${line}`,
    );
    const tui = new TUI(stub as unknown as Terminal);
    tui.start();
    await flush();
    tui.commit(rows);
    await flush();
    const rowOf = (i: number) => stub.height - 1 - rows.length + i;
    const send = (raw: string) => stub.handler!(parseKey(raw));
    return { stub, rows, rowOf, send };
  }

  /** The index of the code block's last row, whether it opens a line or continues one. */
  function lastCodeRow(plain: string[]): number {
    for (let i = plain.length - 1; i >= 0; i--) if (/^\s*[│┆]/.test(plain[i])) return i;
    return -1;
  }

  /** Drags from the first column of row `first` past the end of row `last`. */
  async function copyRows(first: number, last: number, x: { stub: StubTerminal; rowOf: (i: number) => number; send: (raw: string) => void }) {
    x.send(press(0, x.rowOf(first)));
    x.send(drag(x.stub.width - 1, x.rowOf(last)));
    x.send(release(x.stub.width - 1, x.rowOf(last)));
    await flush();
    return copied(x.stub);
  }

  test("a wrapped command copies back exactly, without bars, label or breaks", async () => {
    const answer = await answerRows("Run this:\n\n```sh\n" + COMMAND + "\n```");
    const plain = answer.rows.map(stripAnsi);
    // The first code line is wider than the terminal, so it really did wrap —
    // in the middle of the quoted application path.
    assert.ok(plain.filter((r) => r.trimStart().startsWith("┆")).length >= 3, plain.join("\n"));
    const label = plain.findIndex((r) => r.trimStart().startsWith("╭"));
    const lastCode = lastCodeRow(plain);
    assert.equal(await copyRows(label, lastCode, answer), COMMAND);
  });

  test("copying the whole answer keeps the prose and the command apart", async () => {
    const answer = await answerRows("Run this:\n\n```sh\n" + COMMAND + "\n```");
    const lastCode = lastCodeRow(answer.rows.map(stripAnsi));
    assert.equal(await copyRows(0, lastCode, answer), `Run this:\n\n${COMMAND}`);
  });

  test("a wrapped paragraph copies flush left on every row", async () => {
    const paragraph = "Please run this in your own terminal, not in the capsule. It is the same command as in the README.";
    const answer = await answerRows(paragraph);
    assert.ok(answer.rows.length > 2, "the paragraph wraps");
    const copiedText = await copyRows(0, answer.rows.length - 1, answer);
    assert.ok(copiedText !== null);
    for (const line of copiedText.split("\n")) assert.equal(line, line.trimStart(), JSON.stringify(copiedText));
    assert.equal(copiedText.replace(/\n/g, " "), paragraph);
  });

  test("a list in the answer keeps its own indent", async () => {
    const answer = await answerRows("Steps:\n\n- one\n- two");
    assert.equal(await copyRows(0, answer.rows.length - 1, answer), "Steps:\n\n  • one\n  • two");
  });

  test("a code block that opens the answer sheds the marker and the bar", async () => {
    const answer = await answerRows("```\nls -la\n```");
    assert.equal(await copyRows(0, 0, answer), "ls -la");
  });

  test("a blank line inside the block survives as a blank line", async () => {
    const answer = await answerRows("```\necho one\n\necho two\n```");
    assert.equal(await copyRows(0, 2, answer), "echo one\n\necho two");
  });
});
