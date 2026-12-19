import { test, describe, mock, afterEach } from "node:test";
import assert from "node:assert/strict";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import { WatchLine } from "../src/components/WatchLine.js";
import { stripAnsi } from "../src/tui/index.js";
import type { TUI } from "../src/tui/index.js";
import type { WatchPhase } from "../src/watchMode.js";

class StubTUI {
  width = 80;
  historyLength = 0;
  renders = 0;
  throttled = 0;
  setFocus(): void {}
  requestRender(): void { this.renders++; }
  requestRenderThrottled(): void { this.throttled++; }
}

function setup() {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const tui = new StubTUI();
  const screen = new SessionScreen(tui as unknown as TUI, "/tmp", { kind: "none" } as never);
  return { tui, screen };
}

function watchRows(phase: WatchPhase, width: number): string[] {
  const w = new WatchLine("lead");
  w.setPhase(phase);
  w.setCanSwitch(true);
  return w.render(width);
}

const rule = (width: number) => "\x1b[2m" + "─".repeat(width) + "\x1b[0m";

describe("S2: the wrapped watch line stacks above the rule and footer", () => {
  afterEach(() => mock.timers.reset());

  for (const width of [60, 80]) {
    for (const phase of ["watching", "confirm"] as const) {
      test(`${phase} at ${width}: every watch row, then the rule, then the footer`, () => {
        const { screen } = setup();
        screen.setWatch({ phase, member: "lead", requestPending: false, canSwitch: true });
        const frame = screen.render(width);
        const expected = watchRows(phase, width);
        assert.ok(expected.length > 1, `${expected.length} watch row at ${width}`);
        assert.deepEqual(frame, [...expected, rule(width), frame.at(-1)]);
        assert.ok(!stripAnsi(frame.at(-1)!).includes("watching lead"), "the last row is the footer, not the watch line");
        screen.setWatch(null);
      });
    }

    test(`steering at ${width}: no watch-line text in the frame`, () => {
      const { screen } = setup();
      screen.setWatch({ phase: "steering", member: "lead", requestPending: false, canSwitch: true });
      const frame = screen.render(width).map(stripAnsi).join("\n");
      assert.doesNotMatch(frame, /watching lead|Steer lead\?/);
      screen.setWatch(null);
    });
  }
});
