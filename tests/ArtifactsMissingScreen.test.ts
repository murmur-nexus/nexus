import { test } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import { visibleWidth } from "../src/tui/utils.js";
import { ArtifactsMissingScreen } from "../src/screens/ArtifactsMissingScreen.js";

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

function makeScreen(artifacts: string[], instruction: string): ArtifactsMissingScreen {
  const stub = new StubTerminal();
  const terminal = stub as unknown as Terminal;
  const tui = new TUI(terminal);
  return new ArtifactsMissingScreen(tui, artifacts, instruction);
}

test("names each missing artifact and the install command", () => {
  const screen = makeScreen(
    ["murmur/tool-editor@0.2.0", "murmur/hook-memory@0.7.0", "murmur/driver-anthropic@0.4.0"],
    "mur install",
  );
  const rows = screen.render(80);
  const joined = rows.join("\n");

  assert.ok(joined.includes("murmur/tool-editor@0.2.0"));
  assert.ok(joined.includes("murmur/hook-memory@0.7.0"));
  assert.ok(joined.includes("murmur/driver-anthropic@0.4.0"));
  assert.ok(joined.includes("mur install"));
});

test("renders the cd-prefixed instruction verbatim when given one", () => {
  const screen = makeScreen(["murmur/tool-editor@0.2.0"], "cd /tmp/alt && mur install");
  const rows = screen.render(80);
  assert.ok(rows.join("\n").includes("cd /tmp/alt && mur install"));
});

test("is not styled as an error: no ✗ and no red ANSI code", () => {
  const screen = makeScreen(["murmur/tool-editor@0.2.0"], "mur install");
  const rows = screen.render(80);
  const joined = rows.join("\n");

  assert.ok(!joined.includes("✗"));
  assert.ok(!joined.includes("\x1b[31m"));
  assert.ok(!joined.toLowerCase().includes("nexus error"));
});

test("renders launch warnings after the instruction, within width, and none when empty", () => {
  const tui = new TUI(new StubTerminal() as unknown as Terminal);
  const plain = new ArtifactsMissingScreen(tui, ["a@1"], "mur install");
  const warned = new ArtifactsMissingScreen(tui, ["a@1"], "mur install", [{ title: "Heads up", detail: "detail ".repeat(20) }]);

  assert.ok(!plain.render(40).join("\n").includes("Heads up"));
  const rows = warned.render(40);
  for (const row of rows) assert.ok(visibleWidth(row) <= 40);
  const joined = rows.join("\n");
  assert.ok(joined.indexOf("Heads up") > joined.indexOf("mur install"));
  assert.ok(joined.indexOf("Heads up") < joined.indexOf("Press any key"));
});
