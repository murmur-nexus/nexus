// The touch lock in the tick engine: cards pushed through a real board by the
// fake launcher. An overlapping card waits and is promoted when the holder
// leaves the span, a disjoint card runs alongside, waiting cards are released
// one at a time, and the dependents guard never deadlocks.
import { test } from "node:test";
import assert from "node:assert/strict";

import { formatWait } from "../src/transit/admission/index.js";
import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { createTickEngine, type TickEngine, type TickEntry, type TickReport } from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { fakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type SeedCard } from "./support/transitRun.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";

const T0 = 1_800_000_000_000;

interface Setup {
  board: BoardService;
  launcher: FakeLauncher;
  engine: TickEngine;
  ids: string[];
}

async function setup(spec: RunProjectSpec, cards: (SeedCard & { touches?: string[] })[]): Promise<Setup> {
  const project = makeRunProject(spec);
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(T0) });
  const preset = await loadTestPreset(project.presetFile);
  const ids = (await seedCards(board, cards)).map((c) => c.cardId);
  await board.write((tx) => {
    cards.forEach((c, i) => {
      if (c.touches !== undefined) tx.setCardTouches(ids[i]!, c.touches);
    });
  });
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1), clock: () => T0 });
  return { board, launcher, engine, ids };
}

function waitingFor(report: TickReport, number: number): Extract<TickEntry, { kind: "waiting" }>[] {
  return report.entries.filter((e): e is Extract<TickEntry, { kind: "waiting" }> => e.kind === "waiting" && e.number === number);
}

async function where(board: BoardService, ids: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) {
    const c = await board.getCard(id);
    out.push(`${c.stage}:${c.status}`);
  }
  return out;
}

/** Ends every run in flight, then ticks; the report of that tick. */
async function step(s: Setup): Promise<TickReport> {
  s.launcher.endAll({ exitCode: 0 });
  return s.engine.tick();
}

const FOUR = [{ name: "Plan" }, { name: "Build" }, { name: "Review" }, { name: "Done", roster: null }];

test("two overlapping cards: the second waits on touch-lock, then is promoted once the first reaches until", async () => {
  const s = await setup({ stages: FOUR, touchLock: { from: "Build", until: "Review" } }, [
    { title: "One", stage: "Plan", touches: ["src/a.rs"] },
    { title: "Two", stage: "Plan", touches: ["src/a.rs", "src/c.rs"] },
  ]);
  try {
    await s.engine.tick(); // both dispatched in Plan, outside the span
    assert.equal(s.launcher.running().length, 2);
    const t2 = await step(s);
    assert.deepEqual(await where(s.board, s.ids), ["Build:idle", "Plan:complete"]);
    const [w] = waitingFor(t2, 2);
    assert.ok(w, JSON.stringify(t2.entries, null, 2));
    assert.equal(w.rule, "touch-lock");
    assert.equal(w.point, "enter");
    assert.deepEqual(w.wait.paths, ["src/a.rs"]);
    assert.deepEqual(w.wait.heldBy.map((c) => c.number), [1]);
    assert.equal(
      formatWait(w.wait),
      'touch-lock: the card\'s paths overlap 1 card holding the touch lock (Build to Review): "src/a.rs"; held by #1 "One" (Build); released when each reaches Review or a terminal stage, is archived, or moves back before Build',
    );
    const waitingEvents = (await s.board.listEvents({ cardId: s.ids[1] })).filter((e) => e.kind === "card-waiting");
    assert.equal(waitingEvents.length, 1);

    // One runs Build and reaches Review (until): Two is promoted into Build in that tick.
    const t3 = await step(s);
    assert.deepEqual(await where(s.board, s.ids), ["Review:idle", "Build:idle"], JSON.stringify(t3.entries, null, 2));
  } finally {
    await s.board.close();
  }
});

test("a disjoint card runs alongside an overlapping holder", async () => {
  const s = await setup({ stages: FOUR, touchLock: { from: "Build" } }, [
    { title: "One", stage: "Plan", touches: ["src/a.rs"] },
    { title: "Disjoint", stage: "Plan", touches: ["src/b.rs", "docs"] },
    { title: "Undeclared", stage: "Plan" },
  ]);
  try {
    await s.engine.tick();
    const t2 = await step(s);
    assert.deepEqual(await where(s.board, s.ids), ["Build:idle", "Build:idle", "Build:idle"]);
    assert.equal(t2.entries.filter((e) => e.kind === "waiting").length, 0);
    assert.equal(s.launcher.running().length, 3, "all three run Build side by side");
  } finally {
    await s.board.close();
  }
});

test("three overlapping cards are released one at a time, never all at once", async () => {
  const s = await setup({ stages: FOUR, touchLock: { from: "Build", until: "Review" } }, [
    { title: "One", stage: "Plan", touches: ["src"] },
    { title: "Two", stage: "Plan", touches: ["src/a.rs"] },
    { title: "Three", stage: "Plan", touches: ["src/b.rs", "src/a.rs"] },
  ]);
  try {
    await s.engine.tick();
    await step(s);
    assert.deepEqual(await where(s.board, s.ids), ["Build:idle", "Plan:complete", "Plan:complete"]);
    const t3 = await step(s); // One reaches Review: only Two is promoted
    assert.deepEqual(await where(s.board, s.ids), ["Review:idle", "Build:idle", "Plan:complete"]);
    const [w3] = waitingFor(t3, 3);
    assert.ok(w3, JSON.stringify(t3.entries, null, 2));
    assert.equal(w3.rule, "touch-lock");
    assert.deepEqual(w3.wait.heldBy.map((c) => c.number), [2]);
    await step(s); // Two reaches Review: now Three
    const after = await where(s.board, s.ids);
    assert.deepEqual(after.slice(1), ["Review:idle", "Build:idle"]);
  } finally {
    await s.board.close();
  }
});

test("a split parent waiting inside the span never holds its children: everything finishes in bounded ticks", async () => {
  const s = await setup(
    {
      stages: [{ name: "Plan" }, { name: "Build" }, { name: "Join", depsMustReachTerminal: true }, { name: "Done", roster: null }],
      touchLock: { from: "Build" },
    },
    [
      { title: "Child A", stage: "Plan", touches: ["src/a.rs"] },
      { title: "Child B", stage: "Plan", touches: ["src/b.rs"] },
      { title: "Parent", stage: "Join", dependsOn: [0, 1], touches: ["src"] },
    ],
  );
  try {
    await s.engine.tick();
    for (let i = 0; i < 12; i++) {
      const states = await where(s.board, s.ids);
      if (states.every((x) => x.startsWith("Done"))) break;
      const r = await step(s);
      assert.equal(r.entries.filter((e) => e.kind === "waiting" && e.rule === "touch-lock").length, 0, JSON.stringify(r.entries, null, 2));
    }
    assert.deepEqual(await where(s.board, s.ids), ["Done:idle", "Done:idle", "Done:idle"]);
  } finally {
    await s.board.close();
  }
});

test("a dependency moved back before from is never held by its dependent: both finish in bounded ticks", async () => {
  const s = await setup({ stages: FOUR, touchLock: { from: "Build" } }, [
    { title: "Dependency", stage: "Plan", touches: ["src/a.rs"] },
    { title: "Dependent", stage: "Build", dependsOn: [0], touches: ["src/a.rs"] },
  ]);
  try {
    const t1 = await s.engine.tick();
    // The dependent waits on its dependency, not the other way round.
    assert.equal(waitingFor(t1, 2)[0]?.rule, "dependencies", JSON.stringify(t1.entries, null, 2));
    let sawLockOnDependency = false;
    for (let i = 0; i < 12; i++) {
      if ((await where(s.board, s.ids)).every((x) => x.startsWith("Done"))) break;
      const r = await step(s);
      if (waitingFor(r, 1).some((w) => w.rule === "touch-lock")) sawLockOnDependency = true;
    }
    assert.equal(sawLockOnDependency, false);
    assert.deepEqual(await where(s.board, s.ids), ["Done:idle", "Done:idle"]);
  } finally {
    await s.board.close();
  }
});
