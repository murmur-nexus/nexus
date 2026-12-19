// The touch lock against skip_if in the tick engine: the lock starts at the
// first span stage the card does not skip. A card skipping every span stage
// passes a holder without a touch-lock wait; one skipping only the first stage
// enters it freely and waits at its start; a card that skipped its way into the
// lock holds it; moved back into a stage it skips it holds nothing; and a card
// that skips nothing waits as before. Cards pushed through a real board by the
// fake launcher, whose runs end only when the test ends them.
import { test } from "node:test";
import assert from "node:assert/strict";

import { formatWait } from "../src/transit/admission/index.js";
import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { createTickEngine, type TickEngine, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { cli, setStageKeys } from "./support/intervene.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { fakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

const T0 = 1_800_000_000_000;

// Plan → Build → Prove → Verify → Done (nothing runs); the lock spans Build up to
// Done. Build is skipped for change proofs or docs, Prove and Verify for docs.
const STAGES = [{ name: "Plan" }, { name: "Build" }, { name: "Prove" }, { name: "Verify" }, { name: "Done", roster: null }];
const RULES = {
  Build: { skip_if: { fields: { change: ["proofs", "docs"] } } },
  Prove: { skip_if: { fields: { change: ["docs"] } } },
  Verify: { skip_if: { fields: { change: ["docs"] } } },
};

interface Seed {
  title: string;
  stage: string;
  change: string;
}

interface World {
  dir: string;
  board: BoardService;
  launcher: FakeLauncher;
  engine: TickEngine;
  /** Card ids in seed order. */
  ids: string[];
  /** Every entry of every tick, in order. */
  log: TickEntry[];
  tick: () => Promise<TickEntry[]>;
  /** Ends every live run of the card titled `title`. */
  endRuns: (title: string, exitCode?: number) => void;
  /** Ends `title`'s runs and ticks, at most `max` times, until `done` holds. */
  driveUntil: (title: string, done: () => Promise<boolean>, max?: number) => Promise<void>;
  where: (i: number) => Promise<string>;
}

async function world(seeds: Seed[]): Promise<World> {
  const project = makeRunProject({ stages: STAGES, cardFields: ["change"], touchLock: { from: "Build", until: "Done" } });
  setStageKeys(project.presetFile, RULES);
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(T0) });
  const preset = await loadTestPreset(project.presetFile);
  const ids = (await seedCards(board, seeds.map((s) => ({ title: s.title, stage: s.stage })))).map((c) => c.cardId);
  await board.write((tx) => {
    seeds.forEach((s, i) => {
      tx.setField(ids[i]!, { name: "change", type: "text", value: s.change });
      tx.setCardTouches(ids[i]!, ["src/a.rs"]);
    });
  });
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1), clock: () => T0 });
  const log: TickEntry[] = [];
  const tick = async () => {
    const { entries } = await engine.tick();
    log.push(...entries);
    return entries;
  };
  const endRuns = (title: string, exitCode = 0) => {
    launcher.launches.forEach((l, i) => {
      if (!l.ended && l.kind === "single" && l.request.briefing.includes(title)) launcher.end(i, { exitCode });
    });
  };
  const where = async (i: number) => {
    const c = await board.getCard(ids[i]!);
    return `${c.stage}:${c.status}`;
  };
  const driveUntil = async (title: string, done: () => Promise<boolean>, max = 12) => {
    for (let i = 0; i < max && !(await done()); i++) {
      endRuns(title);
      await tick();
    }
    assert.ok(await done(), JSON.stringify(log, null, 2));
  };
  return { dir: project.dir, board, launcher, engine, ids, log, tick, endRuns, driveUntil, where };
}

function touchWaits(log: readonly TickEntry[], number: number): Extract<TickEntry, { kind: "waiting" }>[] {
  return log.filter((e): e is Extract<TickEntry, { kind: "waiting" }> => e.kind === "waiting" && e.number === number && e.rule === "touch-lock");
}

function bypassed(log: readonly TickEntry[], number: number): Extract<TickEntry, { kind: "bypassed" }>[] {
  return log.filter((e): e is Extract<TickEntry, { kind: "bypassed" }> => e.kind === "bypassed" && e.number === number);
}

/** How many runs were launched for the card titled `title` (its briefing names it). */
function launchesFor(w: World, title: string): number {
  return w.launcher.launches.filter((l) => l.kind === "single" && l.request.briefing.includes(title)).length;
}

test("(a) skip all: a card skipping every span stage passes a holder with no touch-lock wait and runs nothing there", async () => {
  const w = await world([
    { title: "Feature-F", stage: "Build", change: "code" },
    { title: "Gap-G", stage: "Plan", change: "docs" },
  ]);
  try {
    await w.tick(); // F dispatched in Build (holds), G in Plan
    assert.equal(w.launcher.running().length, 2);
    await w.driveUntil("Gap-G", async () => (await w.where(1)) === "Done:idle");
    assert.deepEqual(touchWaits(w.log, 2), []);
    assert.deepEqual(bypassed(w.log, 2).map((e) => [e.stage, e.to, e.moved]), [
      ["Build", "Prove", true],
      ["Prove", "Verify", true],
      ["Verify", "Done", true],
    ]);
    assert.equal(launchesFor(w, "Gap-G"), 1, "G ran Plan only");
    assert.equal(await w.where(0), "Build:idle");
    assert.equal(w.launcher.running().length, 1, "F still runs Build");
  } finally {
    w.launcher.endAll({ exitCode: 0 });
    await w.board.close();
  }
});

test("(b) skip first: the card enters the skipped stage freely and waits at the first stage it does not skip", async () => {
  // F holds in Prove: a card waits only on a holder at the stage it enters or later.
  const w = await world([
    { title: "Feature-F", stage: "Prove", change: "code" },
    { title: "Gap-G", stage: "Plan", change: "proofs" },
  ]);
  try {
    await w.tick();
    await w.driveUntil("Gap-G", async () => (await w.where(1)) === "Build:complete");
    const waits = touchWaits(w.log, 2);
    assert.equal(waits.length, 1, JSON.stringify(w.log, null, 2));
    assert.equal(waits[0]!.stage, "Build", "no wait at Plan to Build");
    assert.equal(waits[0]!.to, "Prove");
    assert.deepEqual(waits[0]!.wait.heldBy.map((c) => c.number), [1]);
    assert.equal(
      formatWait(waits[0]!.wait),
      'touch-lock: the card\'s paths overlap 1 card holding the touch lock (Build to Done): "src/a.rs"; held by #1 "Feature-F" (Prove); released when each reaches Done or a terminal stage, is archived, or moves back before Build',
    );
    assert.deepEqual(bypassed(w.log, 2).map((e) => [e.stage, e.to, e.moved]), [["Build", "Prove", false]]);
    assert.equal(launchesFor(w, "Gap-G"), 1);

    // F runs to Done: G enters Prove on a later tick and runs Prove and Verify.
    await w.driveUntil("Feature-F", async () => (await w.where(0)) === "Done:idle");
    await w.driveUntil("Gap-G", async () => (await w.where(1)) === "Done:idle");
    assert.equal(launchesFor(w, "Gap-G"), 3, "G ran Plan, Prove and Verify");
  } finally {
    w.launcher.endAll({ exitCode: 0 });
    await w.board.close();
  }
});

test("(c) a card that skipped its way into the lock holds it", async () => {
  const w = await world([
    { title: "Gap-G", stage: "Prove", change: "proofs" },
    { title: "Feature-F", stage: "Plan", change: "code" },
  ]);
  try {
    await w.tick(); // G runs Prove, F runs Plan
    w.endRuns("Feature-F");
    await w.tick();
    assert.equal(await w.where(1), "Plan:complete");
    const waits = touchWaits(w.log, 2);
    assert.equal(waits.length, 1, JSON.stringify(w.log, null, 2));
    assert.equal(waits[0]!.to, "Build");
    assert.deepEqual(waits[0]!.wait.heldBy.map((c) => c.number), [1]);
    await w.driveUntil("Gap-G", async () => (await w.where(0)) === "Done:idle");
    // F is promoted in the tick G reaches Done.
    assert.ok((await w.where(1)).startsWith("Build:"), `${await w.where(1)}\n${JSON.stringify(w.log, null, 2)}`);
  } finally {
    w.launcher.endAll({ exitCode: 0 });
    await w.board.close();
  }
});

test("(d) moved back into a stage it skips, the card holds nothing: the waiting card enters", async () => {
  const w = await world([
    { title: "Gap-G", stage: "Verify", change: "proofs" },
    { title: "Feature-F", stage: "Plan", change: "code" },
  ]);
  try {
    await w.tick(); // G runs Verify, F runs Plan
    w.endRuns("Gap-G", 1); // G stalls in Verify, still holding
    w.endRuns("Feature-F");
    await w.tick();
    assert.equal(await w.where(0), "Verify:stalled");
    assert.equal(await w.where(1), "Plan:complete");
    assert.deepEqual(touchWaits(w.log, 2).at(-1)?.wait.heldBy.map((c) => c.number), [1]);

    const back = await cli(w.dir, ["mv", "1", "Build", "--yes", "--project", w.dir]);
    assert.equal(back.code, 0, back.err + back.out);
    assert.equal((await w.board.getCard(w.ids[0]!)).stage, "Build");
    const from = w.log.length;
    const next = await w.tick();
    // F enters Build: G, back in Build, a stage it skips, holds nothing.
    assert.deepEqual(
      next
        .filter((e): e is Extract<TickEntry, { kind: "advanced" }> => e.kind === "advanced" && e.number === 2)
        .map((e) => [e.stage, e.to]),
      [["Plan", "Build"]],
      JSON.stringify(next, null, 2),
    );
    assert.deepEqual(touchWaits(w.log.slice(from), 2).filter((e) => e.point === "enter"), []);
    // In the same tick G skips Build again into Prove, its start, and takes the
    // lock there: F, in Build, then waits to be dispatched (today's rule).
    assert.deepEqual(bypassed(next, 1).map((e) => [e.stage, e.to, e.moved]), [["Build", "Prove", true]]);
    assert.equal(await w.where(0), "Prove:idle");
    assert.ok((await w.where(1)).startsWith("Build:"));
    const dispatchWaits = touchWaits(next, 2).filter((e) => e.point === "dispatch");
    assert.deepEqual(dispatchWaits.map((e) => e.wait.heldBy.map((c) => `${c.number}:${c.stage}`)), [["1:Prove"]]);
  } finally {
    w.launcher.endAll({ exitCode: 0 });
    await w.board.close();
  }
});

test("(e) control: a card that skips no span stage waits at Plan to enter Build as today", async () => {
  const w = await world([
    { title: "Feature-F", stage: "Prove", change: "code" },
    { title: "Gap-G", stage: "Plan", change: "code" },
  ]);
  try {
    await w.tick();
    w.endRuns("Gap-G");
    await w.tick();
    assert.equal(await w.where(1), "Plan:complete");
    const waits = touchWaits(w.log, 2);
    assert.equal(waits.length, 1, JSON.stringify(w.log, null, 2));
    assert.equal(waits[0]!.point, "enter");
    assert.equal(waits[0]!.stage, "Plan");
    assert.equal(waits[0]!.to, "Build");
    assert.equal(
      formatWait(waits[0]!.wait),
      'touch-lock: the card\'s paths overlap 1 card holding the touch lock (Build to Done): "src/a.rs"; held by #1 "Feature-F" (Prove); released when each reaches Done or a terminal stage, is archived, or moves back before Build',
    );
    assert.deepEqual(bypassed(w.log, 2), []);
  } finally {
    w.launcher.endAll({ exitCode: 0 });
    await w.board.close();
  }
});
