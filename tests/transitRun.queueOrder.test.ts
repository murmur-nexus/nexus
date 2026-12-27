// queue_order in the tick engine: which of the cards waiting `complete` in their
// stage moves first, on a real board with the fake launcher. The waiting cards are
// set `complete` before the first tick, so the order of promotion decides, not
// the order in which runs of the same tick are settled.
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type BoardService, type CardStatus } from "../src/transit/board/index.js";
import { createTickEngine, type TickEngine, type TickReport } from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { fakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type SeedCard } from "./support/transitRun.js";

const T0 = 1_800_000_000_000;
const STAGES = [{ name: "Plan" }, { name: "Build" }, { name: "Review" }, { name: "Done", roster: null }];

type QueueOrder = RunProjectSpec["queueOrder"];

interface QueueCard extends SeedCard {
  status?: CardStatus;
  position?: number;
  touches?: string[];
  archived?: boolean;
}

interface Setup {
  board: BoardService;
  launcher: FakeLauncher;
  engine: TickEngine;
}

async function setup(spec: Omit<RunProjectSpec, "stages">, cards: QueueCard[]): Promise<Setup> {
  const project = makeRunProject({ stages: STAGES, ...spec });
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(T0) });
  const preset = await loadTestPreset(project.presetFile);
  const seeded = await seedCards(board, cards);
  await board.write((tx) => {
    cards.forEach((c, i) => {
      const { cardId } = seeded[i]!;
      if (c.position !== undefined) tx.moveCard(cardId, { stage: c.stage, position: c.position });
      if (c.touches !== undefined) tx.setCardTouches(cardId, c.touches);
      if (c.status !== undefined) tx.setCardStatus(cardId, c.status);
      if (c.archived === true) tx.archiveCard(cardId);
    });
  });
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1), clock: () => T0 });
  return { board, launcher, engine };
}

async function titlesIn(board: BoardService, stage: string): Promise<string[]> {
  return (await board.listCards({ stage })).map((c) => c.title);
}

/** The titles of the cards a tick moved on, in the order it moved them. */
async function advanced(board: BoardService, report: TickReport): Promise<string[]> {
  const titles = new Map((await board.listCards()).map((c) => [c.cardId, c.title]));
  return report.entries.flatMap((e) => (e.kind === "advanced" ? [titles.get(e.cardId)!] : []));
}

const orders: { queueOrder: QueueOrder; name: string }[] = [
  { queueOrder: "longest_chain", name: "longest_chain" },
  { queueOrder: "furthest", name: "furthest" },
  { queueOrder: undefined, name: "no queue_order" },
];

for (const { queueOrder, name } of orders) {
  const first = queueOrder === "longest_chain" ? "Head" : "Lone";
  test(`one lock, ${name}: ${first} is the card let in when the holder leaves`, async () => {
    const touches = ["src/a.rs"];
    const s = await setup({ queueOrder, touchLock: { from: "Build", until: "Review" } }, [
      { title: "Holder", stage: "Build", touches },
      { title: "Lone", stage: "Plan", status: "complete", touches },
      { title: "Head", stage: "Plan", status: "complete", touches },
      { title: "Second", stage: "Plan", dependsOn: [2], touches },
      { title: "Third", stage: "Plan", dependsOn: [3], touches },
    ]);
    try {
      await s.engine.tick();
      assert.deepEqual(await titlesIn(s.board, "Build"), ["Holder"]);
      s.launcher.endAll({ exitCode: 0 });
      const report = await s.engine.tick();
      assert.deepEqual(await titlesIn(s.board, "Build"), [first], JSON.stringify(report.entries, null, 2));
    } finally {
      await s.board.close();
    }
  });

  const expected =
    queueOrder === "longest_chain"
      ? ["front", "head", "one", "tie1", "tie2", "low"]
      : ["front", "tie1", "tie2", "low", "head", "one"];
  test(`the order of the sort, ${name}: ${expected.join(", ")}`, async () => {
    const s = await setup({ queueOrder }, [
      { title: "low", stage: "Plan", status: "complete", position: 9 },
      { title: "tie1", stage: "Plan", status: "complete", position: 5 },
      { title: "tie2", stage: "Plan", status: "complete", position: 5 },
      { title: "head", stage: "Plan", status: "complete", position: 20 },
      { title: "mid", stage: "Plan", dependsOn: [3] },
      { title: "end", stage: "Plan", dependsOn: [4] },
      { title: "one", stage: "Plan", status: "complete", position: 30 },
      { title: "dep", stage: "Plan", dependsOn: [6] },
      { title: "front", stage: "Build", status: "complete", position: 99 },
    ]);
    try {
      assert.deepEqual(await advanced(s.board, await s.engine.tick()), expected);
    } finally {
      await s.board.close();
    }
  });
}

test("longest_chain: finished and archived dependents do not count", async () => {
  const s = await setup({ queueOrder: "longest_chain" }, [
    { title: "lone", stage: "Plan", status: "complete" },
    { title: "wasHead", stage: "Plan", status: "complete" },
    { title: "finished", stage: "Done", dependsOn: [1] },
    { title: "archived", stage: "Plan", dependsOn: [1], archived: true },
    { title: "behindArchived", stage: "Plan", dependsOn: [3] },
  ]);
  try {
    assert.deepEqual(await advanced(s.board, await s.engine.tick()), ["lone", "wasHead"]);
  } finally {
    await s.board.close();
  }
});
