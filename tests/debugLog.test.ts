// The opt-in debug log: when it opens, where, and the exact shape of its lines.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";

import {
  describeEvents,
  formatFrameLine,
  formatHeldLine,
  formatReadLine,
  formatTimeoutLine,
  openDebugLog,
  setDebugSinks,
} from "../src/tui/debugLog.js";
import type { DebugSink } from "../src/tui/debugLog.js";
import { parseKey } from "../src/tui/keys.js";
import { TUI } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(os.tmpdir(), "nexus-debuglog-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("openDebugLog", () => {
  test("opens nothing unless a switch is exactly 1", () => {
    withDir((dir) => {
      assert.equal(openDebugLog({}, dir, 42), null);
      assert.equal(openDebugLog({ NEXUS_DEBUG_INPUT: "yes" }, dir, 42), null);
      assert.equal(openDebugLog({ NEXUS_DEBUG_RENDER: "true" }, dir, 42), null);
      assert.deepEqual(readdirSync(dir), []);
    });
  });

  test("either switch alone opens nexus-debug-<pid>.log with a header", () => {
    withDir((dir) => {
      const opened = openDebugLog({ NEXUS_DEBUG_INPUT: "1" }, dir, 42);
      assert.ok(opened);
      assert.equal(opened.sink.path, join(dir, "nexus-debug-42.log"));
      assert.equal(opened.input, true);
      assert.equal(opened.render, false);
      opened.sink.line("hello");
      const lines = readFileSync(opened.sink.path, "utf8").trimEnd().split("\n");
      assert.equal(lines.length, 2);
      assert.match(lines[0], /^\d+\.\d{3} nexus debug log: NEXUS_DEBUG_INPUT at \d{4}-\d\d-\d\dT/);
      assert.match(lines[1], /^\d+\.\d{3} hello$/);

      const render = openDebugLog({ NEXUS_DEBUG_RENDER: "1" }, dir, 43);
      assert.ok(render);
      assert.equal(render.input, false);
      assert.equal(render.render, true);
    });
  });
});

describe("line formats", () => {
  test("a read cut mid-report, and what it held", () => {
    assert.equal(formatReadLine("\x1b[<64;1", []), 'input read="\\u001b[<64;1" events=');
    assert.equal(formatHeldLine("\x1b[<64;1"), 'input held="\\u001b[<64;1"');
    assert.equal(formatTimeoutLine([parseKey("\x1b")]), "input timeout events=escape");
  });

  test("describeEvents names keys, unknown sequences, text and mouse reports", () => {
    const events = [
      parseKey("\x1b[<64;10;5M"),
      parseKey("\x1b[<64;1"),
      parseKey(";5M"),
      parseKey("\x1b[<0;3;4M"),
      parseKey("\x1b"),
    ];
    assert.equal(
      describeEvents(events),
      'wheelup,unknown("\\u001b[<64;1"),text(";5M"),mouse(press,0,2,3),escape',
    );
    assert.equal(
      formatReadLine("\x1b[<65;10;5M", [parseKey("\x1b[<65;10;5M")]),
      'input read="\\u001b[<65;10;5M" events=wheeldown',
    );
  });

  test("frame lines, scrolled with children skipped and live with them timed", () => {
    assert.equal(
      formatFrameLine({
        waitMs: 0.0421, childrenMs: null, composeMs: 0.25, writeMs: 1.5,
        history: 5000, live: 0, scrollTop: 4890, changed: 40, bytes: 4498,
      }),
      "render wait=0.042 children=skipped compose=0.250 write=1.500 history=5000 live=0 scroll=4890 changed=40 bytes=4498",
    );
    assert.equal(
      formatFrameLine({
        waitMs: 2, childrenMs: 0.0566, composeMs: 0.2, writeMs: 0,
        history: 12, live: 2, scrollTop: null, changed: 0, bytes: 0,
      }),
      "render wait=2.000 children=0.057 compose=0.200 write=0.000 history=12 live=2 scroll=live changed=0 bytes=0",
    );
  });
});

class StubTerminal {
  width = 80;
  height = 10;
  handler: InputHandler | undefined;
  write(): void {}
  start(): void {}
  stop(): void {}
  addInputHandler(handler: InputHandler): void { this.handler = handler; }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("a TUI frame scrolled back logs a render line with children skipped", async () => {
  const lines: string[] = [];
  const sink: DebugSink = { path: "/dev/null", line: (text) => lines.push(text) };
  setDebugSinks({ input: null, render: sink });
  try {
    const stub = new StubTerminal();
    const tui = new TUI(stub as unknown as Terminal);
    tui.addChild({ render: () => ["live"] });
    tui.start();
    await flush();
    tui.commit(Array.from({ length: 50 }, (_, i) => `row ${i}`));
    await flush();
    assert.ok(lines.some((l) => l.startsWith("render ") && l.includes("scroll=live") && !l.includes("children=skipped")));

    stub.handler!({ raw: "", key: "pageup", ctrl: false, shift: false, alt: false });
    await flush();
    const last = lines.at(-1)!;
    assert.match(last, /^render wait=\d+\.\d{3} children=skipped /);
    assert.ok(last.includes("history=50"));
    assert.match(last, / scroll=\d+ /);
  } finally {
    setDebugSinks(null);
  }
});
