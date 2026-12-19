// The hand-off panel on its own: what it draws, and what each key does.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { HANDOFF_FOCUSED_HINT, HANDOFF_HINT, HandoffPanel } from "../src/components/HandoffPanel.js";
import { HANDOFF_PANEL_MAX_ROWS, INSIDE_HARNESS_NOTE } from "../src/handoffs.js";
import type { HandoffRow } from "../src/handoffs.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi, visibleWidth, wrapStyled } from "../src/tui/index.js";

const DOWN = parseKey("\x1b[B");
const UP = parseKey("\x1b[A");
const ENTER = parseKey("\r");
const ESC = parseKey("\x1b");

function row(id: string, overrides: Partial<HandoffRow> = {}): HandoffRow {
  return {
    id,
    depth: 0,
    kind: "member",
    name: id,
    state: "working",
    startedAt: 0,
    callerTaskId: "tsk_l",
    reach: { kind: "reachable" },
    followed: false,
    ...overrides,
  };
}

function panel(rows: HandoffRow[], focused = false) {
  const p = new HandoffPanel();
  p.setRows(rows, 12_000);
  p.focused = focused;
  const opened: string[] = [];
  const dismissed: string[] = [];
  let leaves = 0;
  p.onOpen = (id) => opened.push(id);
  p.onDismiss = (id) => dismissed.push(id);
  p.onLeave = () => { leaves++; };
  return { p, opened, dismissed, leaves: () => leaves };
}

describe("rendering", () => {
  test("no rows draw nothing", () => {
    assert.deepEqual(new HandoffPanel().render(80), []);
  });

  test("unfocused: dim rows, a nested row indented under its parent, then the hint", () => {
    const { p } = panel([
      row("worker", { capsule: "tm-team-worker@0.1.0" }),
      row("dlg", { kind: "sub-capsule", name: "reviewer", capsule: "reviewer@1.0.0", parentId: "worker", depth: 1 }),
    ]);
    const lines = p.render(80);
    for (const line of lines) assert.ok(line.startsWith("\x1b[2m"), JSON.stringify(line));
    assert.deepEqual(lines.map(stripAnsi), [
      "  member worker · tm-team-worker@0.1.0 · working · 12s",
      "    └ sub-capsule reviewer@1.0.0 · working · 12s",
      `  ${HANDOFF_HINT}`,
    ]);
  });

  test("focused: the chosen row is marked, and the hint wraps at 60 columns, indented", () => {
    const { p } = panel([row("worker"), row("other")], true);
    p.handleInput(DOWN);
    const lines = p.render(60);
    const plain = lines.map(stripAnsi);
    assert.equal(plain[0], "  member worker · working · 12s");
    assert.equal(plain[1], "› member other · working · 12s");
    const hint = wrapStyled(HANDOFF_FOCUSED_HINT, 60, "\x1b[2m", "  ");
    assert.ok(hint.length > 1, "the focused hint takes more than one row at 60");
    assert.deepEqual(lines.slice(2), hint);
    for (const line of lines) assert.ok(visibleWidth(line) <= 60, JSON.stringify(line));
    for (const line of plain.slice(2)) assert.match(line, /^ {2}\S/);
  });

  test("a long row is cut to the width", () => {
    const { p } = panel([row("w", { state: "failed", reason: "x".repeat(200) })]);
    for (const line of p.render(40)) assert.ok(visibleWidth(line) <= 40, JSON.stringify(line));
  });

  test(`more than ${HANDOFF_PANEL_MAX_ROWS} rows: a window that follows the selection, and an N more line`, () => {
    const rows = Array.from({ length: 11 }, (_, i) => row(`m${i}`));
    const { p } = panel(rows, true);
    let plain = p.render(80).map(stripAnsi);
    assert.equal(plain.filter((l) => l.includes("member m")).length, HANDOFF_PANEL_MAX_ROWS);
    assert.ok(plain.includes("  3 more"), plain.join("\n"));
    for (let i = 0; i < 10; i++) p.handleInput(DOWN);
    plain = p.render(80).map(stripAnsi);
    assert.ok(plain.some((l) => l === "› member m10 · working · 12s"), plain.join("\n"));
    assert.ok(!plain.some((l) => l.includes("member m0 ")), "the first rows scrolled away");
  });

  test("a harness row says nexus cannot open it", () => {
    const { p } = panel([row("toolu_1", { kind: "subagent", name: undefined, reach: { kind: "inside-harness" } })]);
    assert.equal(stripAnsi(p.render(120)[0]), `  subagent · ${INSIDE_HARNESS_NOTE} · working · 12s`);
  });
});

describe("keys", () => {
  test("Enter on a reachable row opens it", () => {
    const { p, opened } = panel([row("worker")], true);
    assert.deepEqual(p.handleInput(ENTER), { consume: true });
    assert.deepEqual(opened, ["worker"]);
  });

  for (const [name, overrides] of [
    ["a harness row", { kind: "subagent", reach: { kind: "inside-harness" } }],
    ["an unreachable row", { reach: { kind: "unreachable", reason: "mur does not list session ses_x" } }],
    ["a pending row", { reach: { kind: "pending" } }],
  ] as [string, Partial<HandoffRow>][]) {
    test(`Enter on ${name} does nothing, and is consumed`, () => {
      const { p, opened } = panel([row("r", overrides)], true);
      assert.deepEqual(p.handleInput(ENTER), { consume: true });
      assert.deepEqual(opened, []);
    });
  }

  test("x clears only a settled row", () => {
    const { p, dismissed } = panel([row("live"), row("done", { state: "done", settledAt: 1 }), row("bad", { state: "failed", settledAt: 1 })], true);
    p.handleInput(parseKey("x"));
    assert.deepEqual(dismissed, []);
    p.handleInput(DOWN);
    p.handleInput(parseKey("x"));
    p.handleInput(DOWN);
    p.handleInput(parseKey("x"));
    assert.deepEqual(dismissed, ["done", "bad"]);
  });

  test("Esc leaves; Up from the first row leaves; Up below it moves", () => {
    const { p, leaves } = panel([row("a"), row("b")], true);
    p.handleInput(DOWN);
    p.handleInput(UP);
    assert.equal(leaves(), 0);
    assert.equal(p.selectedRow()?.id, "a");
    p.handleInput(UP);
    assert.equal(leaves(), 1);
    p.handleInput(ESC);
    assert.equal(leaves(), 2);
  });

  test("every key is consumed", () => {
    const { p } = panel([row("a")], true);
    for (const raw of ["q", "s", "\t", "z", " "]) assert.deepEqual(p.handleInput(parseKey(raw)), { consume: true });
  });

  test("the chosen row stays chosen when rows change around it", () => {
    const { p } = panel([row("a"), row("b")], true);
    p.handleInput(DOWN);
    p.setRows([row("z"), row("a"), row("b")], 0);
    assert.equal(p.selectedRow()?.id, "b");
  });
});
