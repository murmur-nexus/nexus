import { test, describe, mock, afterEach } from "node:test";
import assert from "node:assert/strict";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import { AgentTask } from "../src/components/AgentTask.js";
import { stripAnsi } from "../src/tui/index.js";
import type { TUI } from "../src/tui/index.js";
import type { DisplayItem } from "../src/state.js";

class StubTUI {
  width = 80;
  historyLength = 0;
  renders = 0;
  throttled = 0;
  setFocus(): void {}
  requestRender(): void { this.renders++; }
  requestRenderThrottled(): void { this.throttled++; }
}

function words(n: number): string {
  let s = "";
  for (let i = 0; s.length < n; i++) s += `word${i} `;
  return s.slice(0, n);
}

function setup() {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const tui = new StubTUI();
  const screen = new SessionScreen(
    tui as unknown as TUI,
    "/tmp",
    { kind: "none" } as never,
  );
  return { tui, screen };
}

const plain = (lines: string[]) => lines.map(stripAnsi).join("\n");

describe("SessionScreen text pacing", () => {
  afterEach(() => mock.timers.reset());

  test("a burst is partly revealed on the frame, with the cursor", () => {
    const { screen } = setup();
    const full = words(2000);
    const items: DisplayItem[] = [{ kind: "text", content: full, complete: false }];
    screen.setLiveTask("t", "working", items);
    mock.timers.tick(100);
    const frame = plain(screen.render(80));
    const shown = frame.replace(/\s+/g, "");
    assert.ok(shown.length < full.replace(/\s+/g, "").length);
    assert.ok(shown.includes("word0"));
    assert.ok(frame.includes("▋"));
    screen.clearLiveTask();
  });

  test("settling mid-reveal leaves the whole text and no timers", () => {
    const { tui, screen } = setup();
    const full = words(2000);
    const items: DisplayItem[] = [{ kind: "text", content: full, complete: true }];
    screen.setLiveTask("t", "working", items);
    mock.timers.tick(100);
    screen.render(80);
    screen.clearLiveTask();

    const settled = plain(new AgentTask("completed", items, { answerItem: items[0] }).render(80));
    assert.equal(settled.replace(/[^a-z0-9]/g, ""), full.replace(/[^a-z0-9]/g, ""));

    const before = tui.renders;
    mock.timers.tick(2000);
    assert.equal(tui.renders, before, "no interval left running");
  });

  test("the frame clock ticks at ~33 ms while chunks arrive, without throttled renders", () => {
    const { tui, screen } = setup();
    let content = "";
    for (let i = 0; i < 30; i++) {
      content += "abcdefgh ".repeat(3);
      screen.setLiveTask("t", "working", [{ kind: "text", content, complete: false }]);
      mock.timers.tick(10);
    }
    // 300 ms window; spinner (120 ms) contributes ~2, the pace clock ~9.
    assert.ok(tui.renders >= 9, `renders=${tui.renders}`);
    assert.equal(tui.throttled, 0);
    screen.clearLiveTask();
  });
});
