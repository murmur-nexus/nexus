// `stack_dependencies` and `touch_lock.stack`: a card queues behind a card still in the merge queue,
// is tested on it at the same time, and never lands before it or with work the queue rejected.
// A real board, real git, real /bin/sh stages; each check is held until a file releases it.
import { test } from "node:test";
import assert from "node:assert/strict";

import { loadLs } from "../src/transit/intervene/read.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { patchPreset } from "./support/intervene.js";
import { done, world } from "./support/mergeQueueStack.js";
import { loadTestPreset } from "./support/transitRun.js";

test("a chain queues behind its dependencies, is tested at once and lands in order", async () => {
  const w = await world("stack-chain", { titles: ["a", "b", "c"], deps: { 1: [0], 2: [1] } });
  await w.until(() => w.tested(1) && w.tested(2) && w.tested(3), "all three checks to run at once");
  assert.deepEqual(w.landed(), []);
  // The dependents end first and wait for the card ahead.
  w.go(3);
  w.go(2);
  for (let n = 0; n < 5; n++) await w.tick();
  assert.deepEqual(w.landed(), []);
  w.go(1);
  await w.until(done(w, 0, 1, 2), "all three to land");
  assert.deepEqual(w.landed(), [1, 2, 3]);
  assert.ok(["card-a.txt", "card-b.txt", "card-c.txt"].every((f) => w.files().includes(f)));
});

test("a card queued behind a dependency that needs a person does not count as running", async () => {
  const w = await world("stack-stuck", { titles: ["a", "b"], deps: { 1: [0] } });
  await w.until(() => w.tested(1) && w.tested(2), "both checks to run");
  const running = async () => (await loadLs(w.board, await loadTestPreset(w.presetFile), { tracks: true })).map((r) => r.card.running);
  assert.deepEqual(await running(), [true, true]);
  await w.board.write((tx) => tx.setCardStatus(w.cards[0].cardId, "parked"));
  w.go(2);
  await w.until(async () => (await w.events(1, "merge-queue")).some((e) => (e.payload as { state: string }).state === "waiting"), "the dependent to leave the queue");
  for (let n = 0; n < 4; n++) await w.tick();
  assert.deepEqual(await running(), [false, false]);
  assert.deepEqual(w.landed(), []);
});

test("a restarted driver keeps the order of a stacked queue", async () => {
  const w = await world("stack-restart", { titles: ["a", "b"], deps: { 1: [0] } });
  await w.until(() => w.tested(1) && w.tested(2), "both checks to run");
  w.engine = await w.newEngine();
  w.go(2);
  for (let n = 0; n < 8; n++) await w.tick();
  assert.deepEqual(w.landed(), []);
  w.go(1);
  await w.until(done(w, 0, 1), "both to land");
  assert.deepEqual(w.landed(), [1, 2]);
});

test("a preset that cannot stack safely is refused", async () => {
  const refused = async (change: (stages: Record<string, unknown>[], doc: Record<string, unknown>) => void, message: RegExp) => {
    const w = await world("stack-invalid", { titles: ["a"], lock: true });
    patchPreset(w.presetFile, (stages, doc) => change(stages, doc as Record<string, unknown>));
    await assert.rejects(async () => {
      const loaded = await loadPreset(w.presetFile);
      if (!("stages" in loaded)) throw new Error(JSON.stringify(loaded));
    }, message);
  };
  await refused((_, doc) => delete doc.parent_reset, /needs parent_reset/);
  await refused((stages) => (stages[1].deps_must_reach_terminal = true), /cannot queue behind its dependency/);
  await refused((stages) => delete (stages[2].executor as Record<string, unknown>).stack_dependencies, /touch_lock\.stack needs/);
  await refused((stages) => delete stages[0].merge_dependencies, /needs an earlier stage with merge_dependencies/);
});
