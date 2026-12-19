// A script stage runs at most DEFAULT_SCRIPT_CONCURRENCY cards at once when its preset sets no
// `concurrency`; a number caps it as before, `unlimited` turns the cap off, and a capsule
// stage with no `concurrency` stays uncapped.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { DEFAULT_SCRIPT_CONCURRENCY } from "../src/transit/preset/index.js";
import { createTickEngine, formatEntry, type TickEngine, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const TEN = Array.from({ length: 10 }, (_, i) => ({ title: `Card ${i + 1}`, stage: "Prep" }));

/** Backlog, an unlimited `Prep` script stage, a `Seal` script stage with `seal` as written, Done. */
function sealStages(seal: Partial<StageSpec>): StageSpec[] {
  return [
    { name: "Backlog", roster: null },
    { name: "Prep", script: true, concurrency: "unlimited" },
    { name: "Seal", script: true, ...seal },
    { name: "Done", roster: null },
  ];
}

async function setup(stages: StageSpec[], cards: { title: string; stage: string }[]) {
  const project = makeRunProject({ stages });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  await seedCards(board, cards);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher,
    reports: NO_REPORT_STORE,
    daemonId: dmn(1),
    preflight: PASSING_PREFLIGHT,
  });
  return { project, board, preset, launcher, engine };
}

/** Waits for every run in flight to end, so the next tick settles them all at once. */
async function allRunsEnd(engine: TickEngine): Promise<void> {
  await Promise.all(engine.inFlight().map((f) => f.ended));
}

async function liveOn(board: BoardService, stage: string): Promise<number> {
  return new Set((await board.liveLeases()).filter((l) => l.track === stage).map((l) => l.cardId)).size;
}

function at<K extends TickEntry["kind"]>(entries: TickEntry[], kind: K, stage: string): Extract<TickEntry, { kind: K }>[] {
  return entries.filter((e) => e.kind === kind && "address" in e && e.address === stage) as Extract<TickEntry, { kind: K }>[];
}

/**
 * Ticks Prep's ten runs to their end, then ticks once more: the first tick in which all ten
 * cards are at Seal. Returns that tick's entries.
 */
async function firstSealTick(engine: TickEngine): Promise<TickEntry[]> {
  const prep = (await engine.tick()).entries;
  assert.equal(at(prep, "dispatched", "Prep").length, 10, prep.map(formatEntry).join("\n"));
  await allRunsEnd(engine);
  return (await engine.tick()).entries;
}

/** Ticks until every card is at Done, checking after every tick that Seal never runs more than `cap` cards. */
async function runToDone(board: BoardService, engine: TickEngine, cap: number | null, max = 40): Promise<void> {
  for (let i = 0; i < max; i++) {
    const cards = await board.listCards();
    if (cards.every((c) => c.stage === "Done")) return;
    if (engine.inFlight().length > 0) await allRunsEnd(engine);
    await engine.tick();
    if (cap !== null) assert.ok((await liveOn(board, "Seal")) <= cap, `more than ${cap} live leases on Seal`);
  }
  assert.fail(`not every card reached Done after ${max} ticks: ${(await board.listCards()).map((c) => `${c.number}:${c.stage}`).join(" ")}`);
}

test("S1: a script stage with no concurrency runs 2 cards at once, the other 8 wait naming the default, and all ten reach Done", async () => {
  assert.equal(DEFAULT_SCRIPT_CONCURRENCY, 2);
  const { board, preset, engine } = await setup(sealStages({}), TEN);
  try {
    const seal = preset.stages.find((s) => s.name === "Seal")!;
    assert.deepEqual([seal.concurrency, seal.concurrencySource], [2, "default"]);

    const first = await firstSealTick(engine);
    const dispatched = at(first, "dispatched", "Seal");
    const waiting = at(first, "waiting", "Seal");
    assert.equal(dispatched.length, 2, first.map(formatEntry).join("\n"));
    assert.equal(waiting.length, 8, first.map(formatEntry).join("\n"));
    assert.ok((await liveOn(board, "Seal")) <= 2);
    const cards = new Map((await board.listCards()).map((c) => [c.cardId, c]));
    const heldBy = dispatched
      .map((d) => cards.get(d.cardId)!)
      .sort((a, b) => a.number - b.number)
      .map((c) => `#${c.number} ${JSON.stringify(c.title)} (Seal)`)
      .join(", ");
    for (const w of waiting) {
      assert.equal(
        w.reason,
        `capacity: Seal is running 2 of 2 cards (concurrency, the default for a script stage); held by ${heldBy}; released when a run in Seal ends`,
      );
    }

    await runToDone(board, engine, 2);
    assert.ok((await board.listCards()).every((c) => c.stage === "Done"));
  } finally {
    await engine.drain();
    await board.close();
  }
});

test("S2: concurrency: 3 caps a script stage at 3 with the old text", async () => {
  const { board, preset, engine } = await setup(sealStages({ concurrency: 3 }), TEN);
  try {
    const seal = preset.stages.find((s) => s.name === "Seal")!;
    assert.deepEqual([seal.concurrency, seal.concurrencySource], [3, "set"]);
    const first = await firstSealTick(engine);
    assert.equal(at(first, "dispatched", "Seal").length, 3, first.map(formatEntry).join("\n"));
    const waiting = at(first, "waiting", "Seal");
    assert.equal(waiting.length, 7);
    for (const w of waiting) {
      assert.match(w.reason, /^capacity: Seal is running 3 of 3 cards \(concurrency\); held by #\d+ .*; released when a run in Seal ends$/);
      assert.ok(!w.reason.includes("default"), w.reason);
    }
    await runToDone(board, engine, 3);
  } finally {
    await engine.drain();
    await board.close();
  }
});

test("S3: concurrency: unlimited dispatches all ten in one tick", async () => {
  const { board, preset, engine } = await setup(sealStages({ concurrency: "unlimited" }), TEN);
  try {
    const seal = preset.stages.find((s) => s.name === "Seal")!;
    assert.deepEqual([seal.concurrency, seal.concurrencySource], [null, "unlimited"]);
    const first = await firstSealTick(engine);
    assert.equal(at(first, "dispatched", "Seal").length, 10, first.map(formatEntry).join("\n"));
    assert.equal(at(first, "waiting", "Seal").length, 0);
    await runToDone(board, engine, null);
  } finally {
    await engine.drain();
    await board.close();
  }
});

test("S4: a capsule stage with no concurrency dispatches five cards in one tick", async () => {
  const cards = Array.from({ length: 5 }, (_, i) => ({ title: `Card ${i + 1}`, stage: "Build" }));
  const { board, preset, launcher, engine } = await setup([{ name: "Build" }, { name: "Done", roster: null }], cards);
  try {
    const build = preset.stages.find((s) => s.name === "Build")!;
    assert.deepEqual([build.concurrency, build.concurrencySource], [null, "unset"]);
    const t = (await engine.tick()).entries;
    assert.equal(at(t, "dispatched", "Build").length, 5, t.map(formatEntry).join("\n"));
    assert.equal(at(t, "waiting", "Build").length, 0);
    assert.equal(launcher.launches.length, 5);
  } finally {
    launcher.endAll();
    await engine.drain();
    await board.close();
  }
});
