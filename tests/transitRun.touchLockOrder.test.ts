// Who gets a freed touch lock on a real board with the fake launcher: the card
// that waited longest, whatever the chains and positions say, also against a run
// that ends in the same tick and after a restart.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

import { admit } from "../src/transit/admission/index.js";
import { openBoard, type BoardService, type CardStatus } from "../src/transit/board/index.js";
import { createTickEngine, gatherAdmissionFacts, WorkspaceHolders, type TickEngine } from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { fakeClock } from "./support/transitBoard.js";
import {
  dmn,
  loadTestPreset,
  makeRunProject,
  makeTracksProject,
  rosterExec,
  seedCards,
  type RunProject,
  type RunProjectSpec,
  type SeedCard,
} from "./support/transitRun.js";

const T0 = 1_800_000_000_000;
const STAGES = [{ name: "Plan" }, { name: "Build" }, { name: "Review" }, { name: "Done", roster: null }];
const PATHS = ["src/a.rs"];

interface LockCard extends SeedCard {
  status?: CardStatus;
  position?: number;
  touches?: string[];
  /** Give it an open needs_human item, so nothing moves or runs it. */
  held?: boolean;
}

interface Setup {
  project: RunProject;
  board: BoardService;
  launcher: FakeLauncher;
  engine: TickEngine;
  ids: string[];
}

async function open(project: RunProject, ids: string[] = []): Promise<Setup> {
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(T0) });
  const preset = await loadTestPreset(project.presetFile);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1), clock: () => T0 });
  return { project, board, launcher, engine, ids };
}

/** Adds cards; `dependsOn` counts within `cards`. */
async function add(s: Setup, cards: LockCard[]): Promise<void> {
  const seeded = await seedCards(s.board, cards);
  await s.board.write((tx) => {
    cards.forEach((c, i) => {
      const { cardId } = seeded[i]!;
      if (c.position !== undefined) tx.moveCard(cardId, { stage: c.stage, position: c.position });
      if (c.touches !== undefined) tx.setCardTouches(cardId, c.touches);
      if (c.status !== undefined) tx.setCardStatus(cardId, c.status);
      if (c.held === true) tx.appendEvent({ cardId, kind: "card-notified", payload: {}, needsHuman: true, reason: "held by the test" });
    });
  });
  s.ids.push(...seeded.map((c) => c.cardId));
}

async function setup(spec: Partial<RunProjectSpec>, cards: LockCard[]): Promise<Setup> {
  const s = await open(makeRunProject({ stages: STAGES, touchLock: { from: "Build", until: "Review" }, ...spec }));
  await add(s, cards);
  return s;
}

/** Ends every run in flight, then ticks. */
async function step(s: Setup): Promise<void> {
  s.launcher.endAll({ exitCode: 0 });
  await s.engine.tick();
}

async function where(s: Setup): Promise<string[]> {
  const out: string[] = [];
  for (const id of s.ids) {
    const c = await s.board.getCard(id);
    out.push(`${c.stage}:${c.status}`);
  }
  return out;
}

async function running(s: Setup): Promise<number[]> {
  const live = new Set((await s.board.liveLeases()).map((l) => l.cardId));
  return s.ids.flatMap((id, i) => (live.has(id) ? [i] : []));
}

async function marks(s: Setup, card: number): Promise<number> {
  return (await s.board.listEvents({ cardId: s.ids[card]!, kinds: ["touch-waiting"] })).length;
}

const HOLDER: LockCard = { title: "Holder", stage: "Build", touches: PATHS };

test("the older wait beats a longer chain and a lower position, and is recorded once", async () => {
  const s = await setup({ queueOrder: "longest_chain" }, [HOLDER, { title: "A", stage: "Plan", status: "complete", touches: PATHS }]);
  try {
    await s.engine.tick();
    await add(s, [
      { title: "B", stage: "Plan", status: "complete", touches: PATHS, position: 1 },
      { title: "After B", stage: "Plan", dependsOn: [0], touches: PATHS },
    ]);
    await s.engine.tick();
    await s.engine.tick();
    assert.deepEqual([await marks(s, 1), await marks(s, 2)], [1, 1]);
    await step(s); // Holder reaches Review
    assert.deepEqual((await where(s)).slice(0, 3), ["Review:idle", "Build:idle", "Plan:complete"]);
    await step(s); // then A does
    assert.deepEqual((await where(s)).slice(1, 3), ["Review:idle", "Build:idle"]);
  } finally {
    await s.board.close();
  }
});

test("a run that ends in the tick that frees the lock does not pass the waiting card", async () => {
  const s = await setup({}, [HOLDER, { title: "A", stage: "Plan", status: "complete", touches: PATHS }]);
  try {
    await s.engine.tick();
    await add(s, [{ title: "C", stage: "Plan", touches: PATHS, position: 1 }]);
    await s.engine.tick();
    assert.deepEqual(await running(s), [0, 2]);
    await step(s);
    assert.deepEqual(await where(s), ["Review:idle", "Build:idle", "Plan:complete"]);
  } finally {
    await s.board.close();
  }
});

test("the waiting time survives a restart", async () => {
  let s = await setup({ queueOrder: "longest_chain" }, [
    { ...HOLDER, status: "complete", held: true },
    { title: "A", stage: "Plan", status: "complete", touches: PATHS },
  ]);
  try {
    await s.engine.tick();
    await add(s, [
      { title: "B", stage: "Plan", status: "complete", touches: PATHS, position: 1 },
      { title: "After B", stage: "Plan", dependsOn: [0], held: true },
    ]);
    await s.engine.tick();
    await s.board.close();
    s = await open(s.project, s.ids);
    await s.board.write((tx) => tx.archiveCard(s.ids[0]!));
    await s.engine.tick();
    assert.deepEqual((await where(s)).slice(1, 3), ["Build:idle", "Plan:complete"]);
  } finally {
    await s.board.close();
  }
});

test("idle cards at the lock's first stage: the older wait starts before a newer card above it", async () => {
  const s = await setup({ stages: STAGES.slice(1) }, [HOLDER, { title: "A", stage: "Build", touches: PATHS }]);
  try {
    await s.engine.tick();
    await add(s, [{ title: "B", stage: "Build", touches: PATHS, position: 1 }]);
    await s.engine.tick();
    assert.equal(await marks(s, 1), 1);
    await step(s);
    assert.deepEqual(await running(s), [0, 1]);
  } finally {
    await s.board.close();
  }
});

test("a card held only by one that has not started does not start a wait, so it cannot overtake it", async () => {
  const s = await setup({ maxConcurrentCapsules: 1 }, [
    { title: "Busy", stage: "Review" },
    { title: "First", stage: "Build", touches: PATHS },
    { title: "Next", stage: "Build", touches: PATHS },
  ]);
  try {
    await s.engine.tick();
    await s.engine.tick();
    assert.deepEqual(await running(s), [0]);
    assert.deepEqual([await marks(s, 1), await marks(s, 2)], [0, 0]);
    await step(s);
    assert.deepEqual(await running(s), [1]);
  } finally {
    await s.board.close();
  }
});

test("an older card that another holder still keeps out does not hold up a newer one", async () => {
  const s = await setup({}, [
    { title: "Leaves", stage: "Build", touches: ["x"] },
    { title: "Stays", stage: "Build", status: "complete", touches: ["y"], held: true },
    { title: "Older", stage: "Plan", status: "complete", touches: ["x", "y"] },
  ]);
  try {
    await s.engine.tick();
    await add(s, [{ title: "Newer", stage: "Plan", status: "complete", touches: ["x"] }]);
    await s.engine.tick();
    await step(s);
    assert.deepEqual((await where(s)).slice(2), ["Plan:complete", "Build:idle"]);
  } finally {
    await s.board.close();
  }
});

test("a card is never held by an older one that depends on it: everything finishes in bounded ticks", async () => {
  const s = await setup({}, [
    HOLDER,
    { title: "Dependency", stage: "Plan", touches: PATHS },
    { title: "Between", stage: "Plan", dependsOn: [1] },
    { title: "Older dependent", stage: "Plan", dependsOn: [2], status: "complete", touches: PATHS },
  ]);
  try {
    for (let i = 0; i < 12; i++) await step(s);
    assert.deepEqual(await where(s), Array(4).fill("Done:idle"));
  } finally {
    await s.board.close();
  }
});

test("an idle card on a track is judged by the track's workspace budget, so one kept out by it outranks nobody", async () => {
  const root = path.join(os.tmpdir(), "nexus-lock-order-track-ws");
  const t = makeTracksProject({
    manifests: ["agent"],
    workspace: "none",
    top: { touch_lock: { from: "Build" } },
    stages: [
      {
        name: "Build",
        mode: "branch",
        default_track: "a",
        tracks: [
          { name: "a", executor: rosterExec("agent"), workspace_provider: { type: "tmpdir", budget: 1, config: { root } } },
          { name: "b", executor: rosterExec("agent") },
        ],
        advance_on: "executor_success",
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  const board = await openBoard({ projectDir: t.dir, clock: fakeClock(T0) });
  try {
    const preset = await loadTestPreset(t.presetFile);
    const [first, older] = await seedCards(board, [
      { title: "Has the workspace", stage: "Build" },
      { title: "Older wait", stage: "Build" },
    ]);
    await board.write((tx) => {
      for (const c of [first!, older!]) tx.setCardTouches(c.cardId, PATHS);
      tx.appendEvent({ cardId: older!.cardId, kind: "touch-waiting", payload: {}, needsHuman: false });
    });
    const track = preset.stages[0]!.work;
    assert.ok(track.kind === "tracks");
    const provider = track.tracks[0]!.effectiveWorkspaceProvider;
    const holders = new WorkspaceHolders(async () => null);
    await holders.count(provider, []);
    holders.noteProvisioned(provider, first!.cardId);
    const facts = await gatherAdmissionFacts({ board, preset, machine: null, holders });
    const card = facts.cards.find((c) => c.cardId === first!.cardId)!;
    const decision = admit({ card, destination: preset.stages[0]!, point: "dispatch", capsules: 1, provider }, facts);
    assert.deepEqual(decision, { admitted: true });
  } finally {
    await board.close();
  }
});
