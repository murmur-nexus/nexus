// In a session only the active input takes a click: it moves the cursor and
// gives the input the keyboard back. The rule, the footer, the `/` list, an
// overlay and a disabled input do nothing new.
import { test, describe, mock, afterEach } from "node:test";
import assert from "node:assert/strict";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import { builtinSlashProvider, resolveSlashEntries } from "../src/components/commandRegistry.js";
import type { InputArea } from "../src/components/InputArea.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { parseKey } from "../src/tui/keys.js";
import { TUI, stripAnsi } from "../src/tui/index.js";
import type { Focusable } from "../src/tui/index.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";

class StubTUI {
  width = 80;
  historyLength = 0;
  focus: unknown = null;
  focusCalls: unknown[] = [];
  setFocus(c: unknown): void { this.focusCalls.push(c); this.focus = c; }
  requestRender(): void {}
  requestRenderThrottled(): void {}
  commit(lines: string[]): void { this.historyLength += lines.length; }
}

const ENTRIES = resolveSlashEntries(
  builtinSlashProvider.list({ cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG, warn: () => {} }),
).entries;

const CAPSULE = { name: "local/stub", version: "1.0.0", sessionId: "0123456789abcdef", pid: 4242 };

function setup(opts: { capsule?: boolean; slash?: boolean } = {}) {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const tui = new StubTUI();
  const screen = new SessionScreen(tui as unknown as TUI, "/tmp", { kind: "remote" });
  if (opts.capsule !== false) screen.setCapsule(CAPSULE as never);
  if (opts.slash) screen.setSlashSource(() => ENTRIES);
  const input = (screen as unknown as { inputArea: InputArea }).inputArea;
  const type = (text: string) => { for (const ch of text) input.handleInput(parseKey(ch)); };
  tui.focusCalls = [];
  return { tui, screen, input, type };
}

describe("S8: a click in the session", () => {
  afterEach(() => mock.timers.reset());

  test("(a) a click on the input row moves its cursor", () => {
    const { screen, type } = setup();
    type("hello world");
    assert.equal(screen.render(80)[1], "  › hello world█");
    assert.equal(screen.handleClick(10, 1), true);
    assert.equal(screen.render(80)[1], "  › hello █world");
  });

  test("(b) the rule and the footer take nothing", () => {
    const { screen, type } = setup();
    type("hello world");
    const before = screen.render(80)[1];
    assert.equal(screen.handleClick(10, 2), false);
    assert.equal(screen.handleClick(10, 3), false);
    assert.equal(screen.render(80)[1], before);
  });

  test("(c) a click in the input gives it the keyboard when something else had it", () => {
    const { tui, screen, input, type } = setup();
    type("hello world");
    screen.render(80);
    tui.focus = { other: true };
    assert.equal(screen.handleClick(6, 1), true);
    assert.deepEqual(tui.focusCalls, [input]);
    assert.equal(input.focused, true);
    assert.equal(screen.render(80)[1], "  › he█llo world");
  });

  test("a click while the input already has the keyboard leaves focus alone", () => {
    const { tui, screen, input, type } = setup();
    type("hello world");
    tui.focus = input;
    screen.render(80);
    screen.handleClick(6, 1);
    assert.deepEqual(tui.focusCalls, []);
  });

  test("(d) a disabled input takes nothing and gains no focus", () => {
    const { tui, screen } = setup({ capsule: false });
    screen.render(80);
    assert.equal(screen.handleClick(4, 0), false);
    assert.deepEqual(tui.focusCalls, []);
  });

  test("(e) with the answer overlay up, no row takes a click", () => {
    const { screen, input, type } = setup();
    type("hello world");
    screen.render(80);
    screen.showInputRequired("name?");
    const frame = screen.render(80);
    for (let row = 0; row < frame.length; row++) {
      for (const x of [0, 4, 10]) assert.equal(screen.handleClick(x, row), false, `row ${row}, x ${x}`);
    }
    assert.equal(input.value, "hello world");
    // The cursor is still at the end once the input is back.
    screen.hideInputRequired();
    screen.setInputMode("active");
    assert.equal(screen.render(80)[1], "  › hello world█");
  });

  test("(f) a `/` list row takes nothing; the input row below it moves the cursor and the list stays open", () => {
    const { screen, input, type } = setup({ slash: true });
    type("/");
    const frame = screen.render(80);
    const inputRow = ENTRIES.length + 1;
    assert.equal(frame[inputRow], "  › /█");
    assert.equal(screen.handleClick(6, 1), false);
    assert.equal(input.slashMenuOpen, true);
    assert.equal(screen.handleClick(4, inputRow), true);
    assert.equal(screen.render(80)[inputRow], "  › █/");
    assert.equal(input.slashMenuOpen, true);
  });
});

class StubTerminal {
  width = 80;
  height = 12;
  writes: string[] = [];
  handler: InputHandler | undefined;
  write(data: string): void { this.writes.push(data); }
  start(_onResize: () => void): void {}
  stop(): void {}
  addInputHandler(handler: InputHandler): void { this.handler = handler; }
}

// Renders run on setImmediate, which a top-level setTimeout(0) may beat.
const flush = () => new Promise((resolve) => setTimeout(() => setImmediate(resolve), 0));

describe("S9: end to end through the real TUI", () => {
  afterEach(() => mock.timers.reset());

  test("SGR bytes in, cursor moved, typing inserts there, nothing copied", async () => {
    mock.timers.enable({ apis: ["setInterval", "Date"] });
    const stub = new StubTerminal();
    const tui = new TUI(stub as unknown as Terminal);
    const screen = new SessionScreen(tui, "/tmp", { kind: "remote" });
    tui.addChild(screen);
    tui.start();
    screen.setCapsule(CAPSULE as never);
    const send = (raw: string) => stub.handler!(parseKey(raw));
    const frame = () => (tui as unknown as { previousFrame: string[] }).previousFrame.map(stripAnsi);
    const inputRow = () => frame().findIndex((l) => l.startsWith("  › "));

    for (const ch of "hello world") send(ch);
    await flush();
    const y = inputRow();
    assert.ok(y >= 0, frame().join("\n"));
    assert.ok(frame()[y].startsWith("  › hello world"));

    send(`\x1b[<0;11;${y + 1}M`);
    send(`\x1b[<0;11;${y + 1}m`);
    await flush();
    assert.equal(frame()[y], "  › hello █world");

    send("X");
    await flush();
    const input = (screen as unknown as { inputArea: InputArea }).inputArea;
    assert.equal(input.value, "hello Xworld");
    assert.equal(frame()[inputRow()], "  › hello X█world");
    assert.equal(tui.focus, input as unknown as Focusable);
    assert.ok(!stub.writes.some((w) => w.includes("\x1b]52;")), "nothing was copied");
    tui.stop();
  });
});
