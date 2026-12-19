import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { WatchLine } from "../src/components/WatchLine.js";
import { stripAnsi, truncateToWidth, visibleWidth } from "../src/tui/index.js";
import { watchLine } from "../src/watchMode.js";
import type { WatchExit, WatchOwner, WatchPhase } from "../src/watchMode.js";
import type { KeyEvent } from "../src/tui/keys.js";

const squash = (s: string) => s.replace(/\s+/g, " ");

/** The words a terminal of `width` columns shows of `rows`, cut as `TUI.doRender` cuts them. */
function whole(rows: string[], width: number): string {
  return squash(
    rows
      .map((r) => stripAnsi(truncateToWidth(r, width)).trim())
      .filter((r) => r !== "")
      .join(" "),
  );
}

interface Settings {
  phase: WatchPhase;
  requestPending?: boolean;
  canSwitch?: boolean;
  exit?: WatchExit;
  owner?: WatchOwner;
}

function line(s: Settings): WatchLine {
  const w = new WatchLine("lead");
  w.setPhase(s.phase);
  w.setRequestPending(s.requestPending === true);
  w.setCanSwitch(s.canSwitch === true);
  w.setExit(s.exit ?? "team", s.owner ?? "team");
  return w;
}

const text = (s: Settings) =>
  watchLine(s.phase, "lead", s.requestPending === true, s.canSwitch === true, s.exit ?? "team", s.owner ?? "team");

const cases: { name: string; settings: Settings; multiAt80: boolean }[] = [
  { name: "(a) watching, Tab, back to the team", settings: { phase: "watching", canSwitch: true }, multiAt80: true },
  {
    name: "(b) watching an answer-waiting member, Tab, leave",
    settings: { phase: "watching", requestPending: true, canSwitch: true, exit: "leave", owner: "card" },
    multiAt80: true,
  },
  { name: "(c) confirm, team", settings: { phase: "confirm" }, multiAt80: true },
  { name: "(d) confirm, leave", settings: { phase: "confirm", exit: "leave", owner: "card" }, multiAt80: false },
  { name: "(e) watching a hand-off, back to the session", settings: { phase: "watching", exit: "session", owner: "parent" }, multiAt80: true },
];

describe("S1: the watch line wraps to the width, dim and indented", () => {
  for (const width of [60, 80]) {
    for (const c of cases) {
      test(`${c.name} at ${width}`, () => {
        const rows = line(c.settings).render(width);
        for (const row of rows) {
          assert.ok(visibleWidth(row) <= width, `${visibleWidth(row)} columns: ${JSON.stringify(row)}`);
          assert.ok(row.startsWith("\x1b[2m"), `dim: ${JSON.stringify(row)}`);
          assert.ok(row.endsWith("\x1b[0m"), `reset: ${JSON.stringify(row)}`);
          assert.match(stripAnsi(row), /^ {2}\S/, `two-space indent: ${JSON.stringify(row)}`);
        }
        const expected = text(c.settings);
        assert.ok(whole(rows, width).includes(squash(expected.trim())), `${whole(rows, width)}\n  is missing words of\n${expected}`);
        if (width === 80 && c.multiAt80) assert.ok(rows.length > 1, `${rows.length} row at 80`);
      });
    }
  }

  test("steering renders nothing", () => {
    assert.deepEqual(line({ phase: "steering" }).render(80), []);
  });
});

const TAB: KeyEvent = { raw: "\t", key: "tab", ctrl: false, shift: false, alt: false };
const SHIFT_TAB: KeyEvent = { raw: "\x1b[Z", key: "tab", ctrl: false, shift: true, alt: false };

describe("WatchLine: Tab moves the watch, Shift+Tab does nothing", () => {
  test("S6: Shift+Tab is consumed without switching; Tab switches", () => {
    const w = new WatchLine("lead");
    w.setCanSwitch(true);
    let switches = 0;
    w.onSwitch = () => { switches++; };
    assert.deepEqual(w.handleInput(SHIFT_TAB), { consume: true });
    assert.equal(switches, 0);
    assert.deepEqual(w.handleInput(TAB), { consume: true });
    assert.equal(switches, 1);
  });
});

describe("setSteer: the steer question says what the member will see", () => {
  test("the question follows the policy and target set, wrapped whole; absent, it reads as unknown", () => {
    const w = line({ phase: "confirm" });
    assert.equal(whole(w.render(40), 40), squash(watchLine("confirm", "lead", false).trim()));
    const steer = { conversation: "threaded", target: { kind: "in-flight", taskId: "tsk_1", contextId: "ctx_team" } } as const;
    w.setSteer(steer);
    const rows = w.render(40);
    assert.ok(rows.every((r) => visibleWidth(r) <= 40), rows.join("\n"));
    assert.equal(whole(rows, 40), squash(watchLine("confirm", "lead", false, false, "team", "team", steer).trim()));
    assert.match(whole(rows, 40), /joins the task lead is working on/);
    w.setSteer(undefined);
    assert.match(whole(w.render(40), 40), /nexus cannot tell yet whether lead remembers/);
  });
});

const DOWN: KeyEvent = { raw: "\x1b[B", key: "down", ctrl: false, shift: false, alt: false };

describe("WatchLine: Down goes below the line while watching", () => {
  test("Down calls onDown while watching, and is consumed", () => {
    const w = new WatchLine("lead");
    let downs = 0;
    w.onDown = () => { downs++; };
    assert.deepEqual(w.handleInput(DOWN), { consume: true });
    assert.equal(downs, 1);
  });

  test("in confirm, Down declines like any other key and does not go below", () => {
    const w = new WatchLine("lead");
    w.setPhase("confirm");
    let downs = 0;
    let declines = 0;
    w.onDown = () => { downs++; };
    w.onSteerDeclined = () => { declines++; };
    assert.deepEqual(w.handleInput(DOWN), { consume: true });
    assert.equal(downs, 0);
    assert.equal(declines, 1);
  });

  test("the session exit's words are on the line", () => {
    const w = line({ phase: "watching", exit: "session", owner: "parent" });
    assert.match(whole(w.render(200), 200), /Esc or Ctrl\+C to go back to the session/);
  });
});
