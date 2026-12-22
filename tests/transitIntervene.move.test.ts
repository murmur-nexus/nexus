// `nexus transit mv`: slice 4a.9's two checks (S13, S14; S13 as ab12ad13 left it), a script stage's
// reverse (S15), a forward move admission refuses (S16), and a forward move
// into a stage whose documents or fields the card lacks (S17). `mv --dry-run` (2b4995a2 S15).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { defaultRunScript } from "../src/transit/intervene/context.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { assertAgrees, cli, produce, setStageKeys, snapshot } from "./support/intervene.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, makeTracksProject, rosterExec, seedCards } from "./support/transitRun.js";

const THREE = { stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }] };

async function project(keys: Record<string, Record<string, unknown>> = {}) {
  const p = makeRunProject(THREE);
  setStageKeys(p.presetFile, keys);
  const board = await openBoard({ projectDir: p.dir });
  return { ...p, board };
}

test("S13: a backward move over a stage with reverse_unattended: false and no reverse script goes with --yes, or at a terminal", async () => {
  const p = await project();
  try {
    const [card] = await seedCards(p.board, [{ title: "Rate limits", stage: "Review" }]);
    await produce(p.board, card.cardId, "Review", [{ name: "review-notes" }]);

    const moved = await cli(p.dir, ["mv", "1", "Work", "--yes"], { interactive: false });
    assert.equal(moved.code, 0, moved.err);
    assert.match(moved.out, /reverse "Review": remove its run claims/);
    assert.match(moved.out, /card 1 moved from Review to Work; it is idle there/);
    assert.equal((await p.board.getCard(card.cardId)).stage, "Work");
    assert.deepEqual(await p.board.listDeliverables(card.cardId), []);
    await assertAgrees(p.board);
  } finally {
    await p.board.close();
  }

  const q = await project();
  try {
    const [card] = await seedCards(q.board, [{ title: "Rate limits", stage: "Review" }]);
    await produce(q.board, card.cardId, "Review", [{ name: "review-notes" }]);
    const asked: string[] = [];
    const moved = await cli(q.dir, ["mv", "1", "Work"], { interactive: true, confirm: async (question) => (asked.push(question), true) });
    assert.equal(moved.code, 0, moved.err);
    assert.deepEqual(asked, ["Proceed? [y/N] "]);
    assert.match(moved.out, /card 1 moved from Review to Work; it is idle there/);
    const after = await q.board.getCard(card.cardId);
    assert.equal(after.stage, "Work");
    assert.deepEqual(await q.board.listDeliverables(card.cardId), []);
    await assertAgrees(q.board);
  } finally {
    await q.board.close();
  }
});

test("a backward move removes a reversed stage's superseded deliverables too, marked so in its plan", async () => {
  const p = await project({ Review: { reverse_unattended: true } });
  try {
    const [card] = await seedCards(p.board, [{ title: "Rate limits", stage: "Review" }]);
    await produce(p.board, card.cardId, "Design", [{ name: "design-doc" }]);
    await produce(p.board, card.cardId, "Work", [{ name: "patch" }]);
    await produce(p.board, card.cardId, "Review", [{ name: "review-1" }]);
    await p.board.write((tx) => {
      const t = tx.recordTransition({ cardId: card.cardId, fromStage: "Review", toStage: "Work", outcome: "routed", exit: "return_to", actor: dmn(1) });
      tx.supersedeDeliverables(card.cardId, ["Work", "Review"], t.transitionId);
    });
    await produce(p.board, card.cardId, "Work", [{ name: "patch-2" }]);

    const moved = await cli(p.dir, ["mv", "1", "Work", "--yes"]);
    assert.equal(moved.code, 0, moved.err);
    assert.ok(moved.out.includes('  remove deliverable "review-1" (doc, from Review, superseded): https://example.test/review-1'), moved.out);
    assert.doesNotMatch(moved.out, /remove deliverable "patch/);
    assert.deepEqual(
      (await p.board.listDeliverables(card.cardId, { includeSuperseded: true })).map((d) => [d.name, d.supersededAt === null]),
      [["design-doc", true], ["patch", false], ["patch-2", true]],
    );
  } finally {
    await p.board.close();
  }
});

async function inFlightAtReview(stop: "ended" | "refused") {
  const p = await project({ Review: { reverse_unattended: true } });
  const preset = await loadTestPreset(p.presetFile);
  const [dep, card] = await seedCards(p.board, [
    { title: "Shared client", stage: "Review" },
    { title: "Rate limits", stage: "Review", dependsOn: [0] },
  ]);
  await p.board.write((tx) => {
    tx.setCardStatus(dep.cardId, "complete");
    tx.setField(card.cardId, { name: "owner", type: "text", value: "ana" });
  });
  await produce(p.board, card.cardId, "Design", [{ name: "design-doc" }]);
  await produce(p.board, card.cardId, "Work", [{ name: "patch" }]);
  await produce(p.board, card.cardId, "Review", [{ name: "review-notes" }]);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board: p.board, preset, projectDir: p.dir, launcher, daemonId: dmn(1) });
  const tick = await engine.tick();
  assert.ok(tick.entries.some((e) => e.kind === "dispatched"), JSON.stringify(tick.entries));
  const runId = launcher.launches[0].runId.formationId!;
  const asked: string[] = [];
  const stopFormation = async (id: string) => {
    asked.push(id);
    return stop === "ended" ? { stopped: true, lines: [`stopped ${id}`] } : { stopped: false, lines: [`could not stop ${id}: mur stop exited 1`] };
  };
  const run = await cli(p.dir, ["mv", "2", "Work", "--yes"], { interventions: { stopFormation } });
  return { p, card, dep, launcher, engine, runId, run, asked };
}

test("S14: a running card moved backward: its run is stopped and fenced out, authored fields stay, produced claims go", async () => {
  const s = await inFlightAtReview("ended");
  const { p, card, dep } = s;
  try {
    assert.equal(s.run.code, 0, s.run.err);
    assert.match(s.run.out, new RegExp(`stop run ${s.runId} at Review, in flight since \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC`));
    assert.match(s.run.out, /remove deliverable "review-notes" \(doc, from Review\)/);
    assert.doesNotMatch(s.run.out, /remove deliverable "patch"/);
    assert.match(s.run.out, new RegExp(`card 2 moved from Review to Work; it is idle there; run ${s.runId} was stopped, and nothing it returns is applied`));
    assert.deepEqual(s.asked, [s.runId]);

    const after = await p.board.getCard(card.cardId);
    assert.equal(after.stage, "Work");
    assert.equal(after.status, "idle");
    assert.equal(after.title, "Rate limits");
    assert.deepEqual(after.dependsOn, [dep.cardId]);
    assert.deepEqual(await p.board.getFields(card.cardId), [{ name: "owner", type: "text", value: "ana" }]);
    assert.deepEqual((await p.board.listDeliverables(card.cardId)).map((d) => d.producedBy), ["Design", "Work"]);
    const transitions = await p.board.listTransitions(card.cardId);
    assert.equal(transitions.at(-1)!.outcome, "reversed");
    const events = await p.board.listEvents({ cardId: card.cardId });
    const reversed = events.find((e) => e.kind === "card-reversed");
    assert.ok(reversed);
    assert.deepEqual((reversed.payload as { reversed: string[] }).reversed, ["Review"]);

    const reports = (await p.board.listReports(card.cardId)).length;
    const deliverables = (await p.board.listDeliverables(card.cardId)).length;
    s.launcher.end(0);
    const drained = await s.engine.drain();
    assert.ok(drained.entries.some((e) => e.kind === "fenced-out" && e.number === 2), JSON.stringify(drained.entries));
    assert.equal((await p.board.listReports(card.cardId)).length, reports);
    assert.equal((await p.board.listDeliverables(card.cardId)).length, deliverables);
    assert.equal((await p.board.listTransitions(card.cardId)).length, transitions.length);
    const final = await p.board.getCard(card.cardId);
    assert.equal(final.stage, "Work");
    assert.equal(final.status, "idle");
    await assertAgrees(p.board, { cleared: [card.cardId] });
  } finally {
    await p.board.close();
  }
});

test("S14: when the stop cannot be confirmed, the card stays where it is, stalled, and nothing else changes", async () => {
  const s = await inFlightAtReview("refused");
  const { p, card } = s;
  try {
    assert.equal(s.run.code, 1, s.run.out + s.run.err);
    assert.match(s.run.err, new RegExp(`nexus transit mv could not confirm that run ${s.runId} at Review ended: could not stop`));
    const after = await p.board.getCard(card.cardId);
    assert.equal(after.stage, "Review");
    assert.equal(after.status, "stalled", s.run.out + s.run.err);
    assert.equal((await p.board.listDeliverables(card.cardId)).length, 3);
    const [item] = await p.board.needsHuman({ cardId: card.cardId });
    assert.match(item.reason, /it is fenced out, so nothing it returns is applied, and nothing else was changed$/);
    s.launcher.end(0);
    const drained = await s.engine.drain();
    assert.ok(drained.entries.some((e) => e.kind === "fenced-out"));
    await assertAgrees(p.board);
  } finally {
    await p.board.close();
  }
});

async function scriptProject(reverse: string) {
  const t = makeTracksProject({
    manifests: ["agent"],
    stages: [
      { name: "Plan", executor: rosterExec("agent"), advance_on: "executor_success" },
      { name: "Build", executor: { type: "script", apply: "true", reverse }, advance_on: "executor_success", reverse_unattended: true },
      { name: "Ship", executor: rosterExec("agent"), advance_on: "executor_success", reverse_unattended: true },
    ],
  });
  const board = await openBoard({ projectDir: t.dir });
  const [card] = await seedCards(board, [{ title: "Bump the version", stage: "Ship" }]);
  await produce(board, card.cardId, "Build", [], { sessionId: "ses_script" });
  return { ...t, board, card };
}

test("S15: a backward move runs a script stage's reverse with the card's environment, and stops on its failure", async () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-reverse-out-")), "out.txt");
  process.env.REVERSE_OUT = out;
  const ok = await scriptProject('echo "$card_id $title $workspace" > "$REVERSE_OUT"');
  try {
    const run = await cli(ok.dir, ["mv", "1", "Plan", "--yes"], { interventions: { runScript: defaultRunScript } });
    assert.equal(run.code, 0, run.err);
    assert.match(run.out, new RegExp(`run the reverse script of "Build" in ${ok.dir}; its output goes to ${ok.dir}/\\.nexus/transit/scripts/`));
    assert.equal(fs.readFileSync(out, "utf8"), `${ok.card.cardId} Bump the version \n`);
    assert.equal((await ok.board.getCard(ok.card.cardId)).stage, "Plan");
  } finally {
    await ok.board.close();
  }

  const bad = await scriptProject("echo 'cannot undo the bump' >&2; exit 4");
  try {
    await produce(bad.board, bad.card.cardId, "Ship", [{ name: "release-notes" }]);
    const before = (await bad.board.listDeliverables(bad.card.cardId)).length;
    const run = await cli(bad.dir, ["mv", "1", "Plan", "--yes"], { interventions: { runScript: defaultRunScript } });
    assert.equal(run.code, 1);
    assert.match(run.err, /the reverse script of "Build" failed \(exit 4\): cannot undo the bump; its output is in \S+-reverse-\d+\.log; card 1 was not moved/);
    const after = await bad.board.getCard(bad.card.cardId);
    assert.equal(after.stage, "Ship");
    assert.equal(after.status, "stalled");
    assert.equal((await bad.board.listDeliverables(bad.card.cardId)).length, before);
    await assertAgrees(bad.board);
  } finally {
    await bad.board.close();
  }
});

test("S16: a forward move admission refuses prints its one reason and moves nothing; a manual move ignores stage slots", async () => {
  const p = makeRunProject({
    stages: [{ name: "Backlog", roster: null }, { name: "Work", epicSlots: 1 }, { name: "Review", stageSlots: 1 }],
  });
  const board = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(board, [
      { title: "Ahead", stage: "Review", epic: "e" },
      { title: "Behind", stage: "Backlog", epic: "e" },
      { title: "Other", stage: "Work", epic: "f" },
    ]);
    const [behind] = await board.listCards({ stage: "Backlog" });
    const before = await snapshot(board, behind.cardId);
    const refused = await cli(p.dir, ["mv", "2", "Work"]);
    assert.equal(refused.code, 1);
    const lines = refused.err.trimEnd().split("\n");
    assert.equal(lines.length, 1, refused.err);
    assert.match(lines[0], /^nexus transit mv: card 2 cannot enter Work: epic-slots: /);
    assert.equal(refused.out, "");
    assert.deepEqual(await snapshot(board, behind.cardId), before);

    const moved = await cli(p.dir, ["mv", "3", "Review"]);
    assert.equal(moved.code, 0, moved.err);
    assert.equal(moved.out, "card 3 moved from Work to Review; it is idle there\n");
    assert.equal((await board.findCard({ number: 3 }))!.stage, "Review");
    const t = (await board.listTransitions((await board.findCard({ number: 3 }))!.cardId)).at(-1)!;
    assert.equal(t.outcome, "manual");

    const same = await cli(p.dir, ["mv", "3", "Review"]);
    assert.deepEqual(same, { code: 0, out: "card 3 is already in Review\n", err: "" });
  } finally {
    await board.close();
  }
});

test("S17: mv into a stage whose required kind or field the card lacks are refused until it holds them", async () => {
  const p = makeRunProject({
    deliverableKinds: ["specification"],
    cardFields: ["commit_type"],
    stages: [
      { name: "Backlog", roster: null },
      { name: "Design", produces: ["specification"] },
      { name: "Work", requires: ["specification"] },
      { name: "Review", requiresFields: ["commit_type"] },
    ],
  });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [
      { title: "Rate limits", stage: "Backlog" },
      { title: "Stuck in design", stage: "Design" },
    ]);
    const before = await snapshot(board, card.cardId);
    const refused = await cli(p.dir, ["mv", "1", "Work"]);
    assert.deepEqual(refused, {
      code: 1,
      out: "",
      err: 'nexus transit mv: card 1 cannot enter Work: requires: Work requires a deliverable kind the card does not hold: "specification"; released when a run of Design attaches one\n',
    });
    assert.deepEqual(await snapshot(board, card.cardId), before);

    await produce(board, card.cardId, "Design", [{ name: "spec", kind: "specification" }]);
    const moved = await cli(p.dir, ["mv", "1", "Work"]);
    assert.deepEqual(moved, { code: 0, out: "card 1 moved from Backlog to Work; it is idle there\n", err: "" });

    const noField = await cli(p.dir, ["mv", "1", "Review"]);
    assert.deepEqual(noField, {
      code: 1,
      out: "",
      err: 'nexus transit mv: card 1 cannot enter Review: requires-fields: Review requires a field that is empty on the card: "commit_type"; released when it is set on the card\n',
    });
    await board.write((tx) => tx.setField(card.cardId, { name: "commit_type", type: "text", value: "feat" }));
    assert.equal((await cli(p.dir, ["mv", "1", "Review"])).code, 0);
    assert.equal((await board.getCard(card.cardId)).stage, "Review");

    // A backward move is not admitted: it never waits on what the card holds.
    await board.write((tx) => tx.setField(card.cardId, { name: "commit_type", type: "text", value: null }));
    const back = await cli(p.dir, ["mv", "1", "Backlog"], { interactive: true, confirm: async () => true });
    assert.equal(back.code, 0, back.err);
    assert.equal((await board.getCard(card.cardId)).stage, "Backlog");
  } finally {
    await board.close();
  }
});

test("mv from a stage that runs nothing leaves that stage's lease row, released at fence 1", async () => {
  // The seize's fence is what keeps two interventions on one card from both
  // applying, so an intervention takes the current stage's key even when that
  // stage runs nothing; release keeps the row (one permanent row per key).
  const p = makeRunProject({ stages: [{ name: "Inbox", roster: null }, { name: "Run" }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Rough edges", stage: "Inbox" }]);
    const moved = await cli(p.dir, ["mv", "1", "Run"]);
    assert.equal(moved.code, 0, moved.err);
    assert.equal((await board.getCard(card.cardId)).stage, "Run");
    const leases = await board.listLeases({ cardId: card.cardId });
    assert.deepEqual(
      leases.map((l) => ({ track: l.track, daemonId: l.daemonId, fence: l.fence })),
      [{ track: "Inbox", daemonId: null, fence: 1 }],
    );
  } finally {
    await board.close();
  }
});

test("2b4995a2 S15: mv --dry-run prints the plan and changes nothing; a move mv refuses while planning is refused the same way", async () => {
  const p = await project({ Design: { reverse_unattended: true } });
  try {
    const [card] = await seedCards(p.board, [{ title: "Rate limits", stage: "Design" }]);
    const preview = async (argv: string[]) => {
      const before = await snapshot(p.board, card.cardId);
      const run = await cli(p.dir, ["mv", "1", ...argv, "--dry-run"]);
      assert.equal(run.code, 0, run.err);
      const lines = run.out.trimEnd().split("\n");
      assert.equal(lines[0], 'card 1 "Rate limits" — nexus transit mv will:');
      assert.equal(lines.at(-1), "dry run: nothing was changed");
      assert.doesNotMatch(run.out, /^(drops|conversation):/m);
      assert.deepEqual(await snapshot(p.board, card.cardId), before);
      return run.out;
    };
    assert.match(await preview(["Work"]), /Work/);

    assert.equal((await cli(p.dir, ["mv", "1", "Work"])).code, 0);
    await produce(p.board, card.cardId, "Work", [{ name: "patch" }]);
    const bare = await preview(["Design"]);
    assert.match(bare, /remove deliverable "patch" \(doc, from Work\)/);
    assert.equal(await preview(["Design", "--yes"]), bare);

    const before = await snapshot(p.board, card.cardId);
    const real = await cli(p.dir, ["mv", "1", "Nowhere"]);
    const dry = await cli(p.dir, ["mv", "1", "Nowhere", "--dry-run"]);
    assert.equal(dry.code, 1);
    assert.deepEqual(dry, real);
    const nothing = await cli(p.dir, ["mv", "1", "Work", "--dry-run"]);
    assert.deepEqual([nothing.code, nothing.out], [0, "card 1 is already in Work\n"]);
    assert.deepEqual(await snapshot(p.board, card.cardId), before);
    assert.equal((await cli(p.dir, ["restart", "1", "Design", "--dry-run"])).code, 2, "restart has no dry run");
  } finally {
    await p.board.close();
  }
});
