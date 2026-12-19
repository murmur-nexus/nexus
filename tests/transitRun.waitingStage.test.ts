// A waiting stage (`deps_must_reach_terminal: true`): a card with unfinished
// dependencies may enter it, by a person's `mv`, a run's advance or a
// promotion, and waits there idle until every dependency is terminal or
// archived. `status` lists it under `waiting on dependencies`. A dependent
// waiting in a stage never holds the epic slot its own dependency needs.
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import { createTickEngine, type TickEngine, type TickEntry, type TickReport } from "../src/transit/run/index.js";
import { DEPENDENCY_WAITING_HEADER } from "../src/transit/statusView.js";
import { fakeLauncher, type FakeLaunch, type FakeLauncher } from "./support/fakeLauncher.js";
import { cli, snapshot } from "./support/intervene.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { fakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type SeedCard } from "./support/transitRun.js";

const T0 = 1_800_000_000_000;

interface Setup {
  dir: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: TickEngine;
  ids: string[];
}

async function setup(spec: RunProjectSpec, cards: SeedCard[]): Promise<Setup> {
  const project = makeRunProject(spec);
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(T0) });
  const preset = await loadTestPreset(project.presetFile);
  const ids = (await seedCards(board, cards)).map((c) => c.cardId);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1), clock: () => T0 });
  return { dir: project.dir, board, preset, launcher, engine, ids };
}

function entriesFor(report: TickReport, number: number): TickEntry[] {
  return report.entries.filter((e) => "number" in e && e.number === number);
}

function find<K extends TickEntry["kind"]>(report: TickReport, kind: K, number: number): Extract<TickEntry, { kind: K }> {
  const entry = report.entries.find((e) => e.kind === kind && "number" in e && e.number === number);
  assert.ok(entry, `no ${kind} entry for card ${number} in ${JSON.stringify(report.entries, null, 2)}`);
  return entry as Extract<TickEntry, { kind: K }>;
}

function waiting(report: TickReport, number: number): Extract<TickEntry, { kind: "waiting" }> {
  const all = entriesFor(report, number).filter((e) => e.kind === "waiting");
  assert.equal(all.length, 1, `exactly one waiting entry for card ${number}: ${JSON.stringify(report.entries, null, 2)}`);
  return all[0] as Extract<TickEntry, { kind: "waiting" }>;
}

/** The card's dispatch wait on dependencies, with the numbers of the cards it names. */
function waitsOnDependencies(report: TickReport, number: number, heldBy: number[]): Extract<TickEntry, { kind: "waiting" }> {
  const w = waiting(report, number);
  assert.equal(w.rule, "dependencies");
  assert.equal(w.point, "dispatch");
  assert.equal(w.to, null);
  assert.deepEqual(w.wait.heldBy.map((c) => c.number), heldBy);
  return w;
}

function cardOf(launch: FakeLaunch): number {
  const text = launch.kind === "single" ? launch.request.briefing : "";
  return Number(/Card (\d+):/.exec(text)?.[1]);
}

/** The index of the run launched for card `number` at `stage`, the latest if several. */
function runOf(launcher: FakeLauncher, number: number): number {
  let found = -1;
  launcher.launches.forEach((l, i) => {
    if (cardOf(l) === number) found = i;
  });
  assert.ok(found >= 0, `no launch for card ${number}`);
  return found;
}

async function ok(dir: string, argv: string[]): Promise<string> {
  const run = await cli(dir, argv);
  assert.equal(run.code, 0, `${argv.join(" ")}: ${run.err}${run.out}`);
  return run.out;
}

async function stageAndStatus(board: BoardService, cardId: string): Promise<[string, string]> {
  const card = await board.getCard(cardId);
  return [card.stage, card.status];
}

// Intake (nothing runs, manual) → Observe (waiting stage) → Done.
const OBSERVE_BOARD: RunProjectSpec = {
  stages: [{ name: "Intake", roster: null, advanceOn: "manual" }, { name: "Observe", depsMustReachTerminal: true }, { name: "Done", roster: null }],
};

const PARENT_AND_CHILDREN: SeedCard[] = [
  { title: "Parent", stage: "Intake" },
  { title: "Child two", stage: "Intake" },
  { title: "Child three", stage: "Intake" },
  { title: "Child four", stage: "Intake" },
];

async function parentBoard(): Promise<Setup> {
  const s = await setup(OBSERVE_BOARD, PARENT_AND_CHILDREN);
  await s.board.write((tx) => {
    for (const dep of s.ids.slice(1)) tx.addDependency(s.ids[0], dep);
  });
  return s;
}

const PARENT_LINE =
  '#1 "Parent" (Observe): dependencies: 3 of 3 dependencies have not reached a terminal stage (deps_must_reach_terminal); ' +
  'held by #2 "Child two" (Intake), #3 "Child three" (Intake), #4 "Child four" (Intake); released when each reaches a terminal stage or is archived';

test("S2: a person moves a card with open dependencies into a waiting stage; it waits idle until the last one is terminal or archived", async () => {
  const s = await parentBoard();
  try {
    await ok(s.dir, ["mv", "1", "Observe"]);
    assert.deepEqual(await stageAndStatus(s.board, s.ids[0]), ["Observe", "idle"]);

    const t1 = await s.engine.tick();
    waitsOnDependencies(t1, 1, [2, 3, 4]);
    assert.equal(s.launcher.launches.length, 0);

    await ok(s.dir, ["archive", "2", "--yes"]);
    waitsOnDependencies(await s.engine.tick(), 1, [3, 4]);

    await ok(s.dir, ["mv", "3", "Done"]);
    waitsOnDependencies(await s.engine.tick(), 1, [4]);
    assert.equal(s.launcher.launches.length, 0);

    await ok(s.dir, ["mv", "4", "Done"]);
    const t4 = await s.engine.tick();
    assert.equal(find(t4, "dispatched", 1).stage, "Observe");
    assert.equal(s.launcher.launches.length, 1);
    assert.equal(cardOf(s.launcher.launches[0]), 1);
  } finally {
    s.launcher.endAll();
    await s.board.close();
  }
});

test("S4: status lists a card waiting on its dependencies, in text and JSON, and show names the same wait", async () => {
  const s = await parentBoard();
  try {
    // Nothing waits on a dependency yet: no section, and an empty computed list.
    const before = await ok(s.dir, ["status"]);
    assert.doesNotMatch(before, new RegExp(DEPENDENCY_WAITING_HEADER));
    assert.deepEqual(JSON.parse(await ok(s.dir, ["status", "--json"])).waitingOnDependencies, { computed: true, cards: [] });

    await ok(s.dir, ["mv", "1", "Observe"]);
    const eventsBefore = await s.board.listEvents();
    const text = await ok(s.dir, ["status"]);
    assert.ok(text.includes(`\n${DEPENDENCY_WAITING_HEADER}\n${PARENT_LINE}\n`), text);
    assert.equal(DEPENDENCY_WAITING_HEADER, "waiting on dependencies");
    assert.doesNotMatch(text, /waiting on capacity/);

    const doc = JSON.parse(await ok(s.dir, ["status", "--json"]));
    const keys = Object.keys(doc);
    // waitingOnLocks (aa055b4d) sits between them.
    assert.equal(keys.indexOf("waitingOnDependencies"), keys.indexOf("waitingOnLocks") - 1);
    assert.equal(keys.indexOf("waitingOnLocks"), keys.indexOf("waitingOnCapacity") - 1);
    assert.equal(doc.waitingOnDependencies.computed, true);
    assert.equal(doc.waitingOnDependencies.cards.length, 1);
    const entry = doc.waitingOnDependencies.cards[0];
    assert.deepEqual(Object.keys(entry), ["card", "track", "reason", "rule", "summary", "release", "heldBy"]);
    assert.equal(entry.card.number, 1);
    assert.equal(entry.rule, "dependencies");
    assert.equal(`#1 "Parent" (Observe): ${entry.reason}`, PARENT_LINE);
    assert.equal(entry.summary, "3 of 3 dependencies have not reached a terminal stage (deps_must_reach_terminal)");
    assert.equal(entry.release, "when each reaches a terminal stage or is archived");
    assert.deepEqual(
      entry.heldBy.map((h: { number: number; stage: string; archived: boolean }) => [h.number, h.stage, h.archived]),
      [
        [2, "Intake", false],
        [3, "Intake", false],
        [4, "Intake", false],
      ],
    );
    assert.deepEqual(doc.waitingOnCapacity, { computed: true, cards: [] });

    const shown = await ok(s.dir, ["show", "1"]);
    assert.ok(shown.includes(entry.reason), shown);
    assert.deepEqual(await s.board.listEvents(), eventsBefore, "status and show write nothing");
  } finally {
    await s.board.close();
  }
});

test("S3: a run advances a card that gained dependencies into a waiting stage, with no card-waiting event, and it waits there", async () => {
  const s = await setup(
    {
      stages: [
        { name: "Intake", roster: null, advanceOn: "manual" },
        { name: "Plan" },
        { name: "Observe", depsMustReachTerminal: true },
        { name: "Done", roster: null },
      ],
    },
    [
      { title: "Parent", stage: "Plan" },
      { title: "Child two", stage: "Intake" },
      { title: "Child three", stage: "Intake" },
    ],
  );
  try {
    const t1 = await s.engine.tick();
    assert.equal(find(t1, "dispatched", 1).stage, "Plan");
    await ok(s.dir, ["dep", "add", "1", "--on", "2"]);
    await ok(s.dir, ["dep", "add", "1", "--on", "3"]);

    s.launcher.end(runOf(s.launcher, 1));
    const t2 = await s.engine.tick();
    assert.equal(find(t2, "advanced", 1).to, "Observe");
    waitsOnDependencies(t2, 1, [2, 3]);
    assert.deepEqual(await stageAndStatus(s.board, s.ids[0]), ["Observe", "idle"]);
    const events = (await s.board.listEvents({ cardId: s.ids[0] })).map((e) => e.kind);
    assert.ok(!events.includes("card-waiting"), events.join(", "));
    assert.equal(s.launcher.launches.length, 1);

    await ok(s.dir, ["mv", "2", "Done"]);
    waitsOnDependencies(await s.engine.tick(), 1, [3]);
    assert.equal(s.launcher.launches.length, 1);

    await ok(s.dir, ["mv", "3", "Done"]);
    const t4 = await s.engine.tick();
    assert.equal(find(t4, "dispatched", 1).stage, "Observe");
    assert.equal(s.launcher.launches.length, 2);
  } finally {
    s.launcher.endAll();
    await s.board.close();
  }
});

test("S5: a card waiting complete on a full waiting stage is promoted into it once it frees, then waits there on its dependencies", async () => {
  const s = await setup(
    {
      stages: [
        { name: "Intake", roster: null, advanceOn: "manual" },
        { name: "Plan" },
        { name: "Observe", depsMustReachTerminal: true, stageSlots: 1 },
        { name: "Done", roster: null },
      ],
    },
    [
      { title: "Parent", stage: "Plan" },
      { title: "Child", stage: "Intake" },
      { title: "Resident", stage: "Observe" },
    ],
  );
  try {
    const t1 = await s.engine.tick();
    assert.equal(find(t1, "dispatched", 1).stage, "Plan");
    assert.equal(find(t1, "dispatched", 3).stage, "Observe");
    // The resident's run fails: it stays in Observe, stalled, holding the slot.
    s.launcher.end(runOf(s.launcher, 3), { exitCode: 1 });
    s.launcher.end(runOf(s.launcher, 1));
    const t2 = await s.engine.tick();
    const w = waiting(t2, 1);
    assert.deepEqual([w.rule, w.point, w.to], ["stage-slots", "enter", "Observe"]);
    assert.deepEqual(await stageAndStatus(s.board, s.ids[0]), ["Plan", "complete"]);
    assert.deepEqual(await stageAndStatus(s.board, s.ids[2]), ["Observe", "stalled"]);
    const waits = (await s.board.listEvents({ cardId: s.ids[0] })).filter((e) => e.kind === "card-waiting");
    assert.deepEqual(
      waits.map((e) => (e.payload as { rule: string }).rule),
      ["stage-slots"],
    );

    await ok(s.dir, ["dep", "add", "1", "--on", "2"]);
    await ok(s.dir, ["mv", "3", "Done"]);
    const t3 = await s.engine.tick();
    assert.equal(find(t3, "advanced", 1).to, "Observe");
    waitsOnDependencies(t3, 1, [2]);
    assert.deepEqual(await stageAndStatus(s.board, s.ids[0]), ["Observe", "idle"]);
    assert.equal(s.launcher.launches.length, 2);
  } finally {
    s.launcher.endAll();
    await s.board.close();
  }
});

test("S6: a dependent waiting in a stage under epic_slots 1 does not hold the slot its dependency needs", async () => {
  const s = await setup(
    { stages: [{ name: "Build" }, { name: "Work", epicSlots: 1, depsMustReachTerminal: true }, { name: "Done", roster: null }] },
    [
      { title: "A", stage: "Build", epic: "E" },
      { title: "B", stage: "Build", epic: "E" },
    ],
  );
  try {
    const t1 = await s.engine.tick();
    find(t1, "dispatched", 1);
    find(t1, "dispatched", 2);
    // A gains its dependency on B once both are running in Build (a
    // dependency in the same stage would hold A at dispatch there).
    await ok(s.dir, ["dep", "add", "1", "--on", "2"]);

    s.launcher.end(runOf(s.launcher, 1));
    const t2 = await s.engine.tick();
    assert.equal(find(t2, "advanced", 1).to, "Work");
    waitsOnDependencies(t2, 1, [2]);

    s.launcher.end(runOf(s.launcher, 2));
    const t3 = await s.engine.tick();
    assert.equal(find(t3, "advanced", 2).to, "Work");
    assert.equal(find(t3, "dispatched", 2).stage, "Work");
    assert.ok(!entriesFor(t3, 2).some((e) => e.kind === "waiting"), JSON.stringify(t3.entries, null, 2));
    waitsOnDependencies(t3, 1, [2]);

    s.launcher.end(runOf(s.launcher, 2));
    const t4 = await s.engine.tick();
    assert.equal(find(t4, "advanced", 2).to, "Done");
    assert.equal(find(t4, "dispatched", 1).stage, "Work");
    assert.equal(s.launcher.launches.length, 4);
  } finally {
    s.launcher.endAll();
    await s.board.close();
  }
});

test("S7: without the flag, a person still cannot move a card past a dependency that has not cleared the stage", async () => {
  const s = await setup({ stages: [{ name: "Build" }, { name: "Check" }, { name: "Done", roster: null }] }, [
    { title: "First", stage: "Build" },
    { title: "Second", stage: "Build", dependsOn: [0] },
  ]);
  try {
    const before = await snapshot(s.board, s.ids[1]);
    const run = await cli(s.dir, ["mv", "2", "Check"]);
    assert.equal(run.code, 1);
    assert.match(
      run.err + run.out,
      /card 2 cannot enter Check: dependencies: 1 of 1 dependencies has not cleared Check; held by #1 "First" \(Build\); released when each has moved past Check/,
    );
    assert.deepEqual(await snapshot(s.board, s.ids[1]), before);
  } finally {
    await s.board.close();
  }
});
