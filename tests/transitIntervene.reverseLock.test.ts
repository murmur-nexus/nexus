// ab12ad13: the reverse_unattended: false terminal lock holds only for a move
// or clear that would run a stage's reverse script. A reverse that only
// removes run claims runs nothing, so it goes without a terminal with --yes,
// for a person and for a capsule through the board tool alike. A gated reverse
// script is refused without a terminal, --yes or not, and the refusal ends with
// the command a person runs at one.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type Card } from "../src/transit/board/index.js";
import { defaultRunScript } from "../src/transit/intervene/context.js";
import { gatedReverse, reverseGateRefusal } from "../src/transit/intervene/confirm.js";
import type { InterventionPlan, PlannedReverse } from "../src/transit/intervene/plan.js";
import { serve, type Served } from "./support/boardTool.js";
import { assertAgrees, cli, produce, setStageKeys, snapshot } from "./support/intervene.js";
import { installMurStub } from "./support/murStub.js";
import { makeRunProject, makeTracksProject, rosterExec, seedCards } from "./support/transitRun.js";

// The board tool's mv loads the preset with mur doctor admission; Plan and Ship run a capsule.
const stub = installMurStub();
const servers: Served[] = [];
after(async () => {
  for (const s of servers) await s.close();
  stub.restore();
});

async function servedFor(dir: string): Promise<Served> {
  const s = await serve(dir);
  servers.push(s);
  return s;
}

/** Design → Work → Review, all roster stages with the default reverse_unattended (false); card 1 in Review with a deliverable. */
async function rosterReview() {
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }] });
  const board = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Review" }]);
  await produce(board, card.cardId, "Review", [{ name: "review-notes" }]);
  return { ...p, board, card };
}

test("S7: a person's non-interactive mv out of a roster stage with reverse_unattended: false goes with --yes, and needs --yes", async () => {
  const p = await rosterReview();
  try {
    const before = await snapshot(p.board, p.card.cardId);
    const refused = await cli(p.dir, ["mv", "1", "Work"], { interactive: false });
    assert.equal(refused.code, 1);
    assert.equal(
      refused.err,
      "nexus transit mv: card 1: this removes what is listed above; pass --yes to do it without a terminal. Nothing was changed.\n",
    );
    assert.deepEqual(await snapshot(p.board, p.card.cardId), before);

    const moved = await cli(p.dir, ["mv", "1", "Work", "--yes"], { interactive: false });
    assert.equal(moved.code, 0, moved.err);
    assert.match(moved.out, /reverse "Review": remove its run claims/);
    assert.equal((await p.board.getCard(p.card.cardId)).stage, "Work");
    assert.deepEqual(await p.board.listDeliverables(p.card.cardId), []);
    await assertAgrees(p.board);
  } finally {
    await p.board.close();
  }
});

test("S8: a capsule's mv out of a roster stage with reverse_unattended: false goes through the board tool", async () => {
  const p = await rosterReview();
  await p.board.close();
  const s = await servedFor(p.dir);
  const answer = await s.call({ board: p.dir, verbs: ["read", "mv"] }, { verb: "mv", card: 1, to: "Work", reason: "rework" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const board = await openBoard({ projectDir: p.dir, mustExist: true });
  try {
    assert.equal((await board.getCard(p.card.cardId)).stage, "Work");
    assert.deepEqual(await board.listDeliverables(p.card.cardId), []);
  } finally {
    await board.close();
  }
});

/** Plan (roster) → Build (script; reverse_unattended left false) → Ship (roster); card 1 in Ship, Build produced. */
async function scriptProject(reverse: string) {
  const t = makeTracksProject({
    manifests: ["agent"],
    stages: [
      { name: "Plan", executor: rosterExec("agent"), advance_on: "executor_success" },
      { name: "Build", executor: { type: "script", apply: "true", reverse }, advance_on: "executor_success" },
      { name: "Ship", executor: rosterExec("agent"), advance_on: "executor_success", reverse_unattended: true },
    ],
  });
  const board = await openBoard({ projectDir: t.dir });
  const [card] = await seedCards(board, [{ title: "Bump the version", stage: "Ship" }]);
  await produce(board, card.cardId, "Build", [], { sessionId: "ses_script" });
  return { ...t, board, card };
}

function refusalLines(command: string, n: number, address: string, stage: string, presetFile: string, lift: string): string {
  return (
    `nexus transit ${command}: card ${n}: this runs the reverse script of "${address}", and stage "${stage}" sets reverse_unattended: false, so it runs only with a person at a terminal; nothing was changed. To run it without one, set reverse_unattended: true on "${stage}" in ${presetFile}.\n` +
    `to move it: a person runs ${lift}\n`
  );
}

test("S9: a reverse script on a stage with reverse_unattended: false is refused without a terminal, by person and capsule; at a terminal it asks and runs", async () => {
  const marker = path.join(fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "nexus-reverse-lock-")), "undone");
  const p = await scriptProject(`touch '${marker}'`);
  try {
    const before = await snapshot(p.board, p.card.cardId);
    const refused = await cli(p.dir, ["mv", "1", "Plan", "--yes"], { interactive: false, interventions: { runScript: defaultRunScript } });
    assert.equal(refused.code, 1);
    assert.equal(refused.err, refusalLines("mv", 1, "Build", "Build", p.presetFile, "nexus transit mv 1 Plan"));
    assert.match(refused.out, /run the reverse script of "Build"/);
    assert.equal(fs.existsSync(marker), false);
    assert.deepEqual(await snapshot(p.board, p.card.cardId), before);
  } finally {
    await p.board.close();
  }

  const s = await servedFor(p.dir);
  const answer = await s.call({ board: p.dir, verbs: ["read", "mv"] }, { verb: "mv", card: 1, to: "Plan", reason: "rework" });
  assert.ok(!answer.ok, JSON.stringify(answer));
  assert.equal(answer.error.code, "failed");
  assert.equal(answer.exit, 1);
  const lines = answer.error.message.split("\n");
  assert.equal(lines.at(-1), "to move it: a person runs nexus transit mv 1 Plan");
  assert.equal(`${answer.error.message}\n`, refusalLines("mv", 1, "Build", "Build", p.presetFile, "nexus transit mv 1 Plan"));
  assert.equal(fs.existsSync(marker), false);

  const board = await openBoard({ projectDir: p.dir, mustExist: true });
  try {
    assert.equal((await board.getCard(p.card.cardId)).stage, "Ship");
    const asked: string[] = [];
    const moved = await cli(p.dir, ["mv", "1", "Plan"], {
      interactive: true,
      confirm: async (q) => (asked.push(q), true),
      interventions: { runScript: defaultRunScript },
    });
    assert.equal(moved.code, 0, moved.err);
    assert.deepEqual(asked, ["Proceed? [y/N] "]);
    assert.equal(fs.existsSync(marker), true);
    assert.equal((await board.getCard(p.card.cardId)).stage, "Plan");
    await assertAgrees(board);
  } finally {
    await board.close();
  }
});

test("S11: with a gated claims reverse planned as well, the refusal names the gated reverse script", async () => {
  const p = await scriptProject("true");
  try {
    setStageKeys(p.presetFile, { Ship: { reverse_unattended: false } });
    await produce(p.board, p.card.cardId, "Ship", [{ name: "release-notes" }]);
    const before = await snapshot(p.board, p.card.cardId);
    const refused = await cli(p.dir, ["mv", "1", "Plan", "--yes"], { interactive: false });
    assert.equal(refused.code, 1);
    assert.equal(refused.err, refusalLines("mv", 1, "Build", "Build", p.presetFile, "nexus transit mv 1 Plan"));
    assert.match(refused.out, /reverse "Ship": remove its run claims/);
    assert.deepEqual(await snapshot(p.board, p.card.cardId), before);
  } finally {
    await p.board.close();
  }
});

test("S12: a script track's reverse names the track address and its stage", async () => {
  const t = makeTracksProject({
    manifests: [],
    stages: [
      { name: "Intake", executor: null, advance_on: "manual" },
      {
        name: "Build",
        mode: "fan_out",
        advance_on: "executor_success",
        tracks: [
          { name: "a", executor: { type: "script", apply: "true", reverse: "true" } },
          { name: "b", executor: { type: "script", apply: "true", reverse: "true" } },
        ],
      },
      { name: "Done", join: "all", executor: null, advance_on: "manual" },
    ],
  });
  const board = await openBoard({ projectDir: t.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Spread it", stage: "Done" }]);
    // Only track a produced, so only its reverse script is planned.
    await produce(board, card.cardId, "Build.a", [], { sessionId: "ses_track" });
    const before = await snapshot(board, card.cardId);
    const moved = await cli(t.dir, ["mv", "1", "Intake", "--yes"], { interactive: false });
    assert.equal(moved.code, 1);
    assert.equal(moved.err, refusalLines("mv", 1, "Build.a", "Build", t.presetFile, "nexus transit mv 1 Intake"));
    assert.deepEqual(await snapshot(board, card.cardId), before);
  } finally {
    await board.close();
  }
});

function reverse(over: Partial<PlannedReverse>): PlannedReverse {
  return {
    stage: "Build",
    address: "Build",
    track: null,
    kind: "script",
    script: "undo",
    cwd: "/p",
    workspace: null,
    timeoutSecs: null,
    reverseUnattended: false,
    confirmationBeforeReverse: false,
    output: "/p/.nexus/transit/scripts/c/r.log",
    ...over,
  };
}

function plan(over: Partial<InterventionPlan>): InterventionPlan {
  return {
    command: "mv",
    card: { number: 1, title: "t", stage: "Done", status: "idle" } as Card,
    seen: { stage: "Done", status: "idle", visit: 1, eventId: null },
    keys: [],
    stops: [],
    reverses: [],
    deliverables: [],
    cardDeliverables: [],
    notes: [],
    workspaces: [],
    releases: [],
    move: { from: "Done", fromTrack: null, to: "Plan", toTrack: null, outcome: "reversed" },
    status: null,
    archive: false,
    delete: null,
    keeps: [],
    warnings: [],
    write: "move",
    presetFile: "/p/preset.yaml",
    continues: null,
    degraded: null,
    note: null,
    ...over,
  };
}

test("S13: gatedReverse and reverseGateRefusal: only a script reverse on a locked stage is gated; the lift is a shell line", () => {
  const claims = reverse({ kind: "claims", script: null, output: null, stage: "Review", address: "Review" });
  assert.equal(gatedReverse(plan({ reverses: [claims] })), undefined);
  assert.equal(reverseGateRefusal(plan({ reverses: [claims] })), null);
  assert.equal(reverseGateRefusal(plan({ reverses: [reverse({ reverseUnattended: true })] })), null);
  assert.equal(reverseGateRefusal(plan({ reverses: [] })), null);

  const gated = reverse({});
  const second = reverse({ stage: "Ship", address: "Ship" });
  assert.equal(gatedReverse(plan({ reverses: [claims, gated, second] })), gated);
  assert.equal(
    reverseGateRefusal(plan({ reverses: [claims, gated, second] })),
    `nexus transit mv: card 1: this runs the reverse script of "Build", and stage "Build" sets reverse_unattended: false, so it runs only with a person at a terminal; nothing was changed. To run it without one, set reverse_unattended: true on "Build" in /p/preset.yaml.\nto move it: a person runs nexus transit mv 1 Plan`,
  );
  const lift = (p: InterventionPlan) => reverseGateRefusal(p)?.split("\n").at(-1);
  assert.equal(
    lift(plan({ reverses: [gated], move: { from: "Done", fromTrack: null, to: "In Review", toTrack: null, outcome: "reversed" } })),
    "to move it: a person runs nexus transit mv 1 'In Review'",
  );
  assert.equal(
    lift(plan({ reverses: [gated], move: { from: "Done", fromTrack: null, to: "Work", toTrack: "a", outcome: "reversed" } })),
    "to move it: a person runs nexus transit mv 1 Work.a",
  );
  const noPreset = reverseGateRefusal(plan({ reverses: [gated], presetFile: null }));
  assert.ok(noPreset?.includes(`set reverse_unattended: true on "Build" in the preset.`), noPreset ?? "");
});
