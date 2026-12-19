import { test } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import { visibleWidth } from "../src/tui/utils.js";
import { ErrorScreen } from "../src/screens/ErrorScreen.js";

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

function makeScreen(reason: string): ErrorScreen {
  const stub = new StubTerminal();
  const terminal = stub as unknown as Terminal;
  const tui = new TUI(terminal);
  return new ErrorScreen(tui, reason);
}

test("S1: multi-line reason is fully preserved, wrapped, no row exceeds width", () => {
  const longSegment = Array.from({ length: 10 }, (_, i) => `word${i}`).join(" ");
  const reason = `first line\nCaptured stderr:\n${longSegment}\nlast line`;
  const width = 40;
  const screen = makeScreen(reason);
  const rows = screen.render(width);

  for (const row of rows) {
    assert.ok(visibleWidth(row) <= width, `row exceeds width: ${JSON.stringify(row)}`);
  }

  const joined = rows.join("\n");
  for (const part of ["first line", "Captured stderr:", "word0", "word9", "last line"]) {
    assert.ok(joined.includes(part), `missing expected content: ${part}`);
  }
});

test("S2: single-line reason renders as one row, prefixed and colored red", () => {
  const screen = makeScreen("short failure");
  const rows = screen.render(80);

  const reasonRows = rows.filter((r) => r.includes("short failure"));
  assert.equal(reasonRows.length, 1);
  assert.ok(reasonRows[0].startsWith("\x1b[31m✗ "));
  assert.ok(reasonRows[0].endsWith("\x1b[0m"));

  // No spurious blank rows inserted around the single reason line beyond the
  // screen's fixed layout.
  const idx = rows.indexOf(reasonRows[0]);
  assert.notEqual(rows[idx - 1], "");
});

test("S3: no dead advice about capsule logs", () => {
  const screen = makeScreen("boom");
  const rows = screen.render(80);
  for (const row of rows) {
    assert.ok(!row.includes("Check capsule logs"), `unexpected advice line: ${row}`);
  }
});

function makeTailScreen(tail: readonly string[], dropped?: number, warnings?: readonly { title: string; detail: string }[]): ErrorScreen {
  const tui = new TUI(new StubTerminal() as unknown as Terminal);
  return new ErrorScreen(tui, "capsule exited", "sess-1", "murmur.yaml", tail, warnings, dropped);
}

test("S10: long stderr tail lines wrap, never cut, and continuation rows are indented", () => {
  const line = "[capsule-runtime] warning[W-SEC-009]: capability filesystem.write is broader than the manifest declared";
  const rows = makeTailScreen([line]).render(40);
  for (const row of rows) assert.ok(visibleWidth(row) <= 40, `row too wide: ${JSON.stringify(row)}`);

  const plain = rows.map((r) => r.replace(/\x1b\[[0-9;]*m/g, ""));
  const start = plain.findIndex((r) => r.startsWith("  [capsule-runtime]"));
  assert.ok(start >= 0);
  const tailRows = plain.slice(start, plain.indexOf("", start));
  assert.ok(tailRows.length > 1);
  for (const r of tailRows) assert.ok(r.startsWith("  "));
  assert.equal(tailRows.map((r) => r.slice(2).trim()).join(" "), line);
});

test("S11: dropped stderr lines are counted, singular and plural, and not when zero", () => {
  assert.match(makeTailScreen(["a"], 5).render(80).join("\n"), /5 earlier lines not shown/);
  assert.match(makeTailScreen(["a"], 1).render(80).join("\n"), /1 earlier line not shown/);
  assert.doesNotMatch(makeTailScreen(["a"], 0).render(80).join("\n"), /earlier line/);
  assert.doesNotMatch(makeTailScreen(["a"]).render(80).join("\n"), /earlier line/);
});

test("warnings render after the failure content and before the exit hint, within width", () => {
  const rows = makeTailScreen(["a"], 0, [{ title: "Heads up", detail: "x ".repeat(60) }]).render(40);
  for (const row of rows) assert.ok(visibleWidth(row) <= 40);
  const joined = rows.join("\n");
  assert.ok(joined.indexOf("Heads up") > joined.indexOf("Capsule stderr"));
  assert.ok(joined.indexOf("Heads up") < joined.indexOf("Press any key"));
});

function makeScreenWithHeadline(reason: string, headline?: string): ErrorScreen {
  const stub = new StubTerminal();
  const tui = new TUI(stub as unknown as Terminal);
  return new ErrorScreen(tui, reason, undefined, undefined, undefined, undefined, undefined, headline);
}

test("a headline renders bold directly under the rule, above the red reason", () => {
  const rows = makeScreenWithHeadline("error[E-MAN-003]: bare name", "This manifest names an artifact without its scope.").render(80);
  const rule = rows.findIndex((r) => r.includes("─────"));
  assert.equal(rows[rule + 1], "\x1b[1mThis manifest names an artifact without its scope.\x1b[0m");
  assert.ok(rows[rule + 2].startsWith("\x1b[31m✗ error[E-MAN-003]: bare name"));
});

test("without a headline the screen is unchanged", () => {
  assert.deepEqual(makeScreenWithHeadline("short failure").render(80), makeScreen("short failure").render(80));
  const rows = makeScreen("short failure").render(80);
  const rule = rows.findIndex((r) => r.includes("─────"));
  assert.ok(rows[rule + 1].startsWith("\x1b[31m✗ short failure"));
});
