// The quota line sits on the row right above the input, appears only once a
// window is reported, and leaves a click on the input working.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import { TUI, stripAnsi } from "../src/tui/index.js";
import type { Terminal } from "../src/tui/terminal.js";

class StubTerminal {
  width = 80;
  height = 24;
  write(): void {}
  start(): void {}
  stop(): void {}
  addInputHandler(): void {}
}

// The input takes a click only once a capsule is attached.
const CAPSULE = { name: "local/stub", version: "1.0.0", sessionId: "0123456789abcdef", pid: 4242 };

const QUOTA_ROW = /resets|exhausted|\d+%/;

function setup() {
  const tui = new TUI(new StubTerminal() as unknown as Terminal);
  tui.start();
  const screen = new SessionScreen(tui, "/tmp", { kind: "remote" });
  tui.addChild(screen);
  return { tui, screen };
}

const rows = (screen: SessionScreen) => screen.render(80).map(stripAnsi);

describe("quota line in the live frame", () => {
  test("S3: a fresh screen shows no quota line", () => {
    const { tui, screen } = setup();
    try {
      assert.equal(rows(screen).filter((r) => QUOTA_ROW.test(r)).length, 0);
    } finally {
      tui.stop();
    }
  });

  test("S3: one reported window shows that window alone", () => {
    const { tui, screen } = setup();
    try {
      screen.applyQuotaReport([{ name: "five-hour", used: 0.28, windowMinutes: 300 }]);
      const frame = rows(screen);
      const matches = frame.filter((r) => QUOTA_ROW.test(r));
      assert.equal(matches.length, 1);
      assert.match(matches[0], /5h 28%/);
      assert.ok(frame.every((r) => !r.includes("7d") && !/\b0%/.test(r)));
    } finally {
      tui.stop();
    }
  });

  test("S6: the quota row is above the input with one empty row between, and a click still reaches the input", () => {
    const { tui, screen } = setup();
    try {
      screen.setCapsule(CAPSULE as never);
      screen.applyQuotaReport([{ name: "five-hour", used: 0.28, windowMinutes: 300 }]);
      const frame = rows(screen);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const span = (screen as any).inputSpan as { start: number; count: number };
      assert.ok(span);
      assert.equal(frame.findIndex((r) => QUOTA_ROW.test(r)), span.start - 2);
      assert.equal(screen.handleClick(3, span.start), true);
    } finally {
      tui.stop();
    }
  });
});
