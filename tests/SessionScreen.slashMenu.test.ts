// Where the `/` list sits in the session's live frame: above the input row,
// before the rule and footer, and nowhere while an overlay replaces the input.
import { test, describe, mock, afterEach } from "node:test";
import assert from "node:assert/strict";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import { builtinSlashProvider, resolveSlashEntries } from "../src/components/commandRegistry.js";
import type { InputArea } from "../src/components/InputArea.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi, visibleWidth } from "../src/tui/index.js";
import type { TUI } from "../src/tui/index.js";

class StubTUI {
  width = 80;
  historyLength = 0;
  setFocus(): void {}
  requestRender(): void {}
  requestRenderThrottled(): void {}
  commit(lines: string[]): void { this.historyLength += lines.length; }
}

const ENTRIES = resolveSlashEntries([
  ...builtinSlashProvider.list({ cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG, warn: () => {} }),
  { name: "review", description: "Review a file", kind: "widget", source: "fake", scope: "user", rank: 200, run: () => {} },
]).entries;

const CAPSULE = { name: "local/stub", version: "1.0.0", sessionId: "0123456789abcdef", pid: 4242 };

function setup(withSource: boolean) {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const tui = new StubTUI();
  const screen = new SessionScreen(tui as unknown as TUI, "/tmp", { kind: "remote" });
  screen.setCapsule(CAPSULE as never);
  if (withSource) screen.setSlashSource(() => ENTRIES);
  const input = (screen as unknown as { inputArea: InputArea }).inputArea;
  const type = (text: string) => { for (const ch of text) input.handleInput(parseKey(ch)); };
  return { screen, type };
}

const rule = (width: number) => "\x1b[2m" + "─".repeat(width) + "\x1b[0m";

describe("the / list in the session frame", () => {
  afterEach(() => mock.timers.reset());

  test("/ → list rows, then the input row, then the rule, then the footer, inside 80 columns", () => {
    const { screen, type } = setup(true);
    type("/");
    const frame = screen.render(80);
    assert.equal(frame.length, ENTRIES.length + 4);
    const plain = frame.map(stripAnsi);
    assert.equal(frame[0], "");
    assert.match(plain[1], /^  ❯ \/help /);
    assert.match(plain[2], /^    \/config /);
    assert.match(plain[3], /^    \/tasks /);
    assert.match(plain[4], /^    \/trigger /);
    assert.match(plain[5], /^    \/loop /);
    assert.match(plain[6], /^    \/review /);
    assert.equal(frame[7], "  › /█");
    assert.equal(frame[8], rule(80));
    assert.match(plain[9], /local\/stub@v1\.0\.0/);
    for (const line of frame) assert.ok(visibleWidth(line) <= 80, JSON.stringify(line));
  });

  test("/zzzq → the frame equals the frame with no source and the same value", () => {
    const withList = setup(true);
    withList.type("/zzzq");
    const a = withList.screen.render(80);
    mock.timers.reset();
    const without = setup(false);
    without.type("/zzzq");
    const b = without.screen.render(80);
    assert.deepEqual(a, b);
  });

  test("with the /config overlay open, no list rows show", () => {
    const { screen, type } = setup(true);
    type("/");
    screen.showConfigOverlay(DEFAULT_CONFIG, () => {});
    const plain = screen.render(80).map(stripAnsi).join("\n");
    assert.doesNotMatch(plain, /\/help|\/review|❯ \//);
  });
});
