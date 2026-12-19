// Where the hand-off panel sits in the session's live frame, how the focus reaches it
// and comes back, and the transcript held back while a hand-off's watch has the screen.
import { test, describe, mock, afterEach } from "node:test";
import assert from "node:assert/strict";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import { HandoffPanel } from "../src/components/HandoffPanel.js";
import type { InputArea } from "../src/components/InputArea.js";
import { builtinSlashProvider, resolveSlashEntries } from "../src/components/commandRegistry.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import type { HandoffRow } from "../src/handoffs.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi } from "../src/tui/index.js";
import type { Focusable, TUI } from "../src/tui/index.js";

class StubTUI {
  width = 80;
  history: string[] = [];
  commits: string[][] = [];
  focusedComponent: Focusable | null = null;
  get historyLength(): number { return this.history.length; }
  setFocus(c: Focusable | null): void {
    if (this.focusedComponent) this.focusedComponent.focused = false;
    this.focusedComponent = c;
    if (c) c.focused = true;
  }
  requestRender(): void {}
  requestRenderThrottled(): void {}
  commit(lines: string[]): void {
    this.commits.push(lines);
    this.history.push(...lines);
  }
  replaceHistory(lines: string[]): void { this.history = [...lines]; }
  /** A key as the TUI routes it when no binding takes it: to the focused component. */
  key(raw: string): void { this.focusedComponent?.handleInput(parseKey(raw)); }
}

const CAPSULE = { name: "local/stub", version: "1.0.0", sessionId: "0123456789abcdef", pid: 4242 };
const DOWN = "\x1b[B";

function row(id: string, overrides: Partial<HandoffRow> = {}): HandoffRow {
  return {
    id,
    depth: 0,
    kind: "member",
    name: id,
    capsule: "tm-team-worker@0.1.0",
    state: "working",
    startedAt: 0,
    callerTaskId: "tsk_l",
    reach: { kind: "reachable" },
    followed: false,
    ...overrides,
  };
}

function setup() {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const tui = new StubTUI();
  const screen = new SessionScreen(tui as unknown as TUI, "/tmp", { kind: "remote" });
  screen.setCapsule(CAPSULE as never);
  return { tui, screen };
}

const rule = (width: number) => "\x1b[2m" + "─".repeat(width) + "\x1b[0m";
const panelOf = (screen: SessionScreen) => (screen as unknown as { handoffPanel: HandoffPanel }).handoffPanel;
const inputOf = (screen: SessionScreen) => (screen as unknown as { inputArea: Focusable }).inputArea;

describe("the panel in the live frame", () => {
  afterEach(() => mock.timers.reset());

  test("between the input row and the rule", () => {
    const { screen } = setup();
    screen.setHandoffs([row("worker")], 12_000);
    const frame = screen.render(80);
    const plain = frame.map(stripAnsi);
    assert.equal(plain[0], "  1 background capsule running");
    assert.equal(frame[1], "");
    assert.equal(frame[2], "  › █");
    assert.equal(plain[3], "  member worker · tm-team-worker@0.1.0 · working · 12s");
    assert.equal(plain[4], "  ↓ to choose a hand-off");
    assert.equal(frame[5], rule(80));
    assert.equal(frame.length, 7);
  });

  test("control: with no rows, the frame is the frame of a screen that never had hand-offs", () => {
    const a = setup();
    a.screen.setHandoffs([row("worker")], 0);
    a.screen.setHandoffs([], 0);
    const withEmpty = a.screen.render(80);
    mock.timers.reset();
    const b = setup();
    assert.deepEqual(withEmpty, b.screen.render(80));
  });
});

describe("the focus reaches the panel and comes back", () => {
  afterEach(() => mock.timers.reset());

  test("Down at an empty input focuses the panel on its first row; Esc goes back", () => {
    const { tui, screen } = setup();
    screen.setHandoffs([row("worker"), row("other")], 0);
    tui.key(DOWN);
    assert.equal(tui.focusedComponent, panelOf(screen));
    assert.equal(panelOf(screen).selectedRow()?.id, "worker");
    assert.match(stripAnsi(screen.render(80)[3]), /^› member worker/);
    tui.key("\x1b");
    assert.equal(tui.focusedComponent, inputOf(screen));
  });

  test("Down with text typed does not", () => {
    const { tui, screen } = setup();
    screen.setHandoffs([row("worker")], 0);
    tui.key("h");
    tui.key(DOWN);
    assert.equal(tui.focusedComponent, inputOf(screen));
  });

  test("with the / list open, Down moves the list and not the panel", () => {
    const { tui, screen } = setup();
    const entries = resolveSlashEntries(
      builtinSlashProvider.list({ cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG, warn: () => {} }),
    ).entries;
    screen.setSlashSource(() => entries);
    screen.setHandoffs([row("worker")], 0);
    tui.key("/");
    const input = inputOf(screen) as unknown as InputArea;
    assert.equal(input.slashMenuOpen, true);
    assert.equal(input.selectedAddress(), "help");
    tui.key(DOWN);
    assert.equal(tui.focusedComponent, inputOf(screen));
    assert.equal(input.selectedAddress(), "config");
  });

  test("a Down the prompt uses, on a row above its last, moves the cursor and not the focus", () => {
    const { tui, screen } = setup();
    screen.setHandoffs([row("worker")], 0);
    // A long word wraps onto a second row of the prompt; Home puts the cursor on the first.
    for (const ch of "x".repeat(120)) tui.key(ch);
    tui.key("\x1b[H");
    tui.key(DOWN);
    assert.equal(tui.focusedComponent, inputOf(screen));
  });

  test("Down with no rows stays in the input, and focusHandoffs says so", () => {
    const { tui, screen } = setup();
    tui.key(DOWN);
    assert.equal(tui.focusedComponent, inputOf(screen));
    assert.equal(screen.focusHandoffs(), false);
  });

  test("Down on the watch line focuses the panel; Esc goes back to the watch line", () => {
    const { tui, screen } = setup();
    screen.setWatch({ phase: "watching", member: "lead", requestPending: false });
    const watchLine = tui.focusedComponent;
    screen.setHandoffs([row("worker")], 0);
    tui.key(DOWN);
    assert.equal(tui.focusedComponent, panelOf(screen));
    tui.key("\x1b");
    assert.equal(tui.focusedComponent, watchLine);
  });

  test("when the rows run out while the panel has the focus, it goes back", () => {
    const { tui, screen } = setup();
    screen.setHandoffs([row("worker")], 0);
    tui.key(DOWN);
    screen.setHandoffs([], 0);
    assert.equal(tui.focusedComponent, inputOf(screen));
  });

  test("Enter and x on the panel reach the screen's callbacks", () => {
    const { tui, screen } = setup();
    const opened: string[] = [];
    const dismissed: string[] = [];
    screen.onHandoffOpen = (id) => opened.push(id);
    screen.onHandoffDismiss = (id) => dismissed.push(id);
    screen.setHandoffs([row("worker"), row("old", { state: "done", settledAt: 1 })], 0);
    screen.focusHandoffs();
    tui.key("\r");
    tui.key(DOWN);
    tui.key("x");
    assert.deepEqual(opened, ["worker"]);
    assert.deepEqual(dismissed, ["old"]);
  });
});

describe("the transcript while suspended", () => {
  afterEach(() => mock.timers.reset());

  test("a system message reaches no commit while suspended, and is drawn on resume", () => {
    const { tui, screen } = setup();
    screen.showSystemMessage("before");
    const before: string[] = [...tui.history];
    screen.suspendTranscript();
    tui.replaceHistory([]);
    const commits = tui.commits.length;
    screen.showSystemMessage("while away");
    screen.addSettledMessage({ id: "u-1", role: "user", text: "typed elsewhere" });
    assert.equal(tui.commits.length, commits, "nothing reached tui.commit");
    assert.equal(tui.history.length, 0);
    screen.resumeTranscript();
    const text = tui.history.map(stripAnsi).join("\n");
    for (const line of before) assert.ok(tui.history.includes(line), `lost: ${String(line)}`);
    assert.match(text, /while away/);
    assert.match(text, /typed elsewhere/);
  });

  test("while suspended the screen moves no focus", () => {
    const { tui, screen } = setup();
    screen.suspendTranscript();
    const elsewhere = { focused: false, render: () => [], handleInput: () => ({ consume: true }) };
    tui.setFocus(elsewhere);
    screen.showInputRequired("which?");
    screen.setWatch({ phase: "watching", member: "lead", requestPending: false });
    assert.equal(tui.focusedComponent, elsewhere);
    screen.resumeTranscript();
    screen.returnFocus();
    assert.notEqual(tui.focusedComponent, elsewhere);
  });
});
