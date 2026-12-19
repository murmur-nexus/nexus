// A stage's touches_from: after a successful run, the last deliverable of the
// named kind becomes the card's touch declaration in the run's result write;
// an invalid file fails the run; no such deliverable warns; a run that did not
// succeed is not read. Scripts run for real (/bin/sh).
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { createTickEngine, readTouchesFrom, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface Ran {
  board: BoardService;
  cardId: string;
  entries: TickEntry[];
}

/** One card through Plan (a script with `apply`) and on, ticking until Plan's run has been reaped. */
async function runPlan(apply: string, extra: Partial<StageSpec> = {}, before: string[] = ["old/path"]): Promise<Ran> {
  const project = makeRunProject({
    deliverableKinds: ["touch-list", "specification"],
    touchLock: { from: "Build" },
    stages: [
      { name: "Plan", script: { apply }, produces: ["touch-list", "specification"], touchesFrom: "touch-list", ...extra },
      { name: "Build", script: true },
      { name: "Done", roster: null },
    ],
  });
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: "Declares", stage: "Plan" }]);
  await board.write((tx) => tx.setCardTouches(card.cardId, before));
  const engine = await createTickEngine({ board, preset, projectDir: project.dir, launcher: fakeLauncher(), reports: NO_REPORT_STORE, daemonId: dmn(1), preflight: PASSING_PREFLIGHT });
  const entries: TickEntry[] = [];
  for (let i = 0; i < 10 && !entries.some((e) => e.kind === "ended"); i++) {
    entries.push(...(await engine.tick()).entries);
    if (engine.inFlight().length > 0) await engine.whenAnyRunEnds();
  }
  return { board, cardId: card.cardId, entries };
}

function ended(entries: TickEntry[]): Extract<TickEntry, { kind: "ended" }> {
  const e = entries.find((x): x is Extract<TickEntry, { kind: "ended" }> => x.kind === "ended");
  assert.ok(e, JSON.stringify(entries, null, 2));
  return e;
}

test("a valid touch list becomes the card's declaration in the run's result write, and the card moves on", async () => {
  const r = await runPlan(
    'cd "$workspace" && printf "# planned\\n./src/b.rs\\nsrc/a.rs\\n\\nsrc/a.rs\\n" > touch.txt && echo "touch-list touch.txt" >> "$TRANSIT_DELIVERABLES"',
  );
  try {
    assert.equal(ended(r.entries).verdict.outcome, "success");
    const card = await r.board.getCard(r.cardId);
    assert.deepEqual(card.touches, ["src/a.rs", "src/b.rs"]);
    assert.equal(card.stage, "Build");
    // The result write is one commit, and its message names the change.
    const { commits } = await r.board.history({ cardId: r.cardId });
    const withTouches = commits.filter((c) => c.message.includes("touches set to src/a.rs, src/b.rs"));
    assert.equal(withTouches.length, 1, commits.map((c) => c.message).join("\n"));
    assert.match(withTouches[0]!.message, /card 1 .*advanced Plan→Build/);
  } finally {
    await r.board.close();
  }
});

test("an invalid touch list fails the run with a touches_from summary and leaves the declaration", async () => {
  const r = await runPlan('cd "$workspace" && printf "src/a.rs\\nsrc/*.rs\\n" > touch.txt && echo "touch-list touch.txt" >> "$TRANSIT_DELIVERABLES"');
  try {
    const e = ended(r.entries);
    assert.equal(e.verdict.outcome, "failed");
    assert.match(
      e.summary,
      /^touches_from: the touch-list deliverable "touch\.txt" is not a valid touch list: line 2 "src\/\*\.rs": globs are not supported; name a file, or a directory that covers everything under it\. The run reported: /,
    );
    const card = await r.board.getCard(r.cardId);
    assert.deepEqual(card.touches, ["old/path"]);
    assert.equal(card.stage, "Plan");
    assert.equal(card.status, "stalled", "normal failure routing: no on_outcome stalls the card");
    const [report] = await r.board.listReports(r.cardId);
    assert.equal(report!.outcome, "failed");
  } finally {
    await r.board.close();
  }
});

test("a deliverable that names a missing file fails the run", async () => {
  const r = await runPlan('echo "touch-list /nonexistent/nexus-touch.txt" >> "$TRANSIT_DELIVERABLES"');
  try {
    const e = ended(r.entries);
    // The script deliverables check refuses a missing file before touches_from reads it; either way the run fails and nothing is written.
    assert.equal(e.verdict.outcome, "failed");
    assert.deepEqual((await r.board.getCard(r.cardId)).touches, ["old/path"]);
  } finally {
    await r.board.close();
  }
});

test("no deliverable of the kind: a warning, and the declaration is unchanged", async () => {
  const r = await runPlan("true");
  try {
    assert.equal(ended(r.entries).verdict.outcome, "success");
    const warning = r.entries.find((e) => e.kind === "warning" && /touches_from/.test(e.message));
    assert.ok(warning, JSON.stringify(r.entries, null, 2));
    assert.equal(
      (warning as Extract<TickEntry, { kind: "warning" }>).message,
      "card 1: Plan attached no touch-list deliverable for touches_from, so its touch declaration is unchanged",
    );
    const card = await r.board.getCard(r.cardId);
    assert.deepEqual(card.touches, ["old/path"]);
    assert.equal(card.stage, "Build");
  } finally {
    await r.board.close();
  }
});

test("a run that did not succeed is not read: post_conditions failing leaves a valid list unread", async () => {
  const r = await runPlan(
    'cd "$workspace" && printf "src/new.rs\\n" > touch.txt && : > spec.md && echo "touch-list touch.txt" >> "$TRANSIT_DELIVERABLES" && echo "specification spec.md" >> "$TRANSIT_DELIVERABLES"',
    { postConditions: [{ deliverable_kind: "specification", non_empty: true }] },
  );
  try {
    const e = ended(r.entries);
    assert.equal(e.verdict.outcome, "failed");
    assert.match(e.summary, /^post_conditions failed/);
    assert.deepEqual((await r.board.getCard(r.cardId)).touches, ["old/path"]);
    assert.equal(r.entries.some((x) => x.kind === "warning" && /touches_from/.test(x.message)), false);
  } finally {
    await r.board.close();
  }
});

test("a script that exits non-zero is not read", async () => {
  const r = await runPlan('cd "$workspace" && printf "src/new.rs\\n" > touch.txt && echo "touch-list touch.txt" >> "$TRANSIT_DELIVERABLES" && exit 3');
  try {
    assert.equal(ended(r.entries).verdict.outcome, "failed");
    assert.deepEqual((await r.board.getCard(r.cardId)).touches, ["old/path"]);
  } finally {
    await r.board.close();
  }
});

test("readTouchesFrom: the last deliverable of the kind, outside-the-workspace and unreadable refusals", async () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-touches-from-")));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-touches-out-")));
  fs.writeFileSync(path.join(ws, "first.txt"), "src/first\n");
  fs.writeFileSync(path.join(ws, "second.txt"), "src/second\n");
  fs.writeFileSync(path.join(outside, "far.txt"), "src/far\n");
  fs.mkdirSync(path.join(ws, "dir"));
  const read = (deliverables: { name: string; kind: string; uri: string }[]) => readTouchesFrom({ deliverableKind: "touch-list", deliverables, workspace: ws });
  assert.deepEqual(
    await read([
      { name: "first.txt", kind: "touch-list", uri: "first.txt" },
      { name: "second.txt", kind: "touch-list", uri: "second.txt" },
      { name: "other", kind: "specification", uri: "first.txt" },
    ]),
    { kind: "set", entries: ["src/second"], name: "second.txt" },
  );
  assert.deepEqual(await read([{ name: "spec", kind: "specification", uri: "first.txt" }]), { kind: "none", deliverableKind: "touch-list" });
  const far = await read([{ name: "far.txt", kind: "touch-list", uri: path.join(outside, "far.txt") }]);
  assert.equal(far.kind, "refused");
  assert.match((far as { problem: string }).problem, /^touches_from: the touch-list deliverable "far\.txt" is not a file inside the card's workspace/);
  const dir = await read([{ name: "dir", kind: "touch-list", uri: "dir" }]);
  assert.match((dir as { problem: string }).problem, /^touches_from: the touch-list deliverable "dir" cannot be read: .* is a directory, not a file$/);
  const web = await read([{ name: "web", kind: "touch-list", uri: "https://example.invalid/t.txt" }]);
  assert.match((web as { problem: string }).problem, /^touches_from: the touch-list deliverable "web" cannot be read: /);
  fs.writeFileSync(path.join(ws, "empty.txt"), "# nothing yet\n");
  assert.deepEqual(await read([{ name: "empty.txt", kind: "touch-list", uri: "empty.txt" }]), { kind: "set", entries: [], name: "empty.txt" });
});
