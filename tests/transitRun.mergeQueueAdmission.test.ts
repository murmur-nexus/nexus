// What holds a card out of a merge queue, and what a merge_queue stage refuses in a preset.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cli, patchPreset } from "./support/intervene.js";
import { allTesting, inStage, landed, realScripts, world } from "./support/mergeQueue.js";
import { loadTestPreset } from "./support/transitRun.js";

test("a card never lands before one it depends on, whichever entered the queue first", async () => {
  const w = await world("deps", {
    cards: [
      { title: "card 1", stage: "Wait" },
      { title: "card 2", stage: "Land", dependsOn: [0] },
    ],
  });
  w.go(2);
  await w.tick();
  await w.tick();
  assert.deepEqual(w.tested(2), [], "card 1 is not in the queue yet");
  const moved = await cli(w.projectDir, ["mv", "1", "Land", "--yes"], { interventions: realScripts });
  assert.equal(moved.code, 0, moved.out + moved.err);
  await w.until(allTesting(w, 1), "card 1's check");
  for (let i = 0; i < 3; i++) await w.tick();
  assert.deepEqual(w.tested(2), [], "a card waits for its dependency to land");
  assert.match((await cli(w.projectDir, ["why", "2"])).out, /depends on card 1|dependencies/);
  w.go(1);
  await w.until(inStage(w, 1, "Done"), "card 2 done");
  assert.deepEqual(landed(w), [1, 2]);
});

test("a dependency given to a card while it is tested takes it out of the queue until that one lands", async () => {
  const w = await world("newdep", { cards: [1, 2].map((n) => ({ title: `card ${n}`, stage: "Land" })) });
  await w.tick();
  await w.until(allTesting(w, 1, 2), "both checks");
  await w.board.write((tx) => tx.addDependency(w.cards[0].cardId, w.cards[1].cardId));
  w.go(1);
  w.go(2);
  await w.until(inStage(w, 0, "Done"), "card 1 done");
  assert.deepEqual(landed(w), [2, 1]);
});

test("touch_lock still holds: cards that declare the same path are not queued together", async () => {
  const w = await world("touch", {
    cards: [1, 2].map((n) => ({ title: `card ${n}`, stage: "Land" })),
    patch: (_land, preset) => void (preset.touch_lock = { from: "Land" }),
  });
  await w.board.write((tx) => w.cards.forEach((c) => tx.setCardTouches(c.cardId, ["shared"])));
  w.go(2);
  await w.tick();
  await w.until(allTesting(w, 1), "card 1's check");
  for (let i = 0; i < 3; i++) await w.tick();
  assert.deepEqual(w.tested(2), []);
  w.go(1);
  await w.until(inStage(w, 1, "Done"), "card 2 done");
  assert.deepEqual(landed(w), [1, 2]);
});

test("requires still holds: a card without the deliverable is not tested", async () => {
  const w = await world("requires", {
    cards: [{ title: "card 1", stage: "Land" }],
    patch: (land, preset) => {
      preset.deliverable_kinds = [{ name: "code-plan" }];
      land.requires = ["code-plan"];
      (preset.stages as Record<string, unknown>[]).find((s) => s.name === "Build")!.produces = ["code-plan"];
    },
  });
  w.go(1);
  for (let i = 0; i < 3; i++) await w.tick();
  assert.deepEqual(w.tested(1), []);
  assert.match((await cli(w.projectDir, ["why", "1"])).out, /code-plan/);
});

test("deps_must_reach_terminal still holds at a merge_queue stage", async () => {
  const w = await world("terminal", {
    cards: [
      { title: "card 1", stage: "Wait" },
      { title: "card 2", stage: "Land", dependsOn: [0] },
    ],
    patch: (land) => void (land.deps_must_reach_terminal = true),
  });
  w.go(2);
  for (let i = 0; i < 3; i++) await w.tick();
  assert.deepEqual(w.tested(2), []);
  const moved = await cli(w.projectDir, ["mv", "1", "Done", "--yes"], { interventions: realScripts });
  assert.equal(moved.code, 0, moved.out + moved.err);
  await w.until(inStage(w, 1, "Done"), "card 2 done");
  assert.deepEqual(landed(w), [2]);
});

test("parent_reset still holds: a dependency moved back mid test keeps the card from landing", async () => {
  const w = await world("reset", {
    cards: [
      { title: "card 1", stage: "Done" },
      { title: "card 2", stage: "Land", dependsOn: [0] },
    ],
    patch: (_land, preset) => void (preset.parent_reset = {}),
  });
  const start = w.main();
  await w.tick();
  await w.until(allTesting(w, 2), "card 2's check");
  const moved = await cli(w.projectDir, ["mv", "1", "Wait", "--yes"], { interventions: realScripts });
  assert.equal(moved.code, 0, moved.out + moved.err);
  w.go(2);
  for (let i = 0; i < 4; i++) await w.tick();
  assert.deepEqual(landed(w), []);
  assert.equal(w.main(), start);
});

test("the preset refuses a merge_queue stage that could not work", async () => {
  const w = await world("preset", { cards: [] });
  const file = path.join(w.projectDir, ".nexus", "transit", "preset.yaml");
  const good = fs.readFileSync(file, "utf8");
  const refused = async (change: (land: Record<string, unknown>) => void, message: RegExp) => {
    fs.writeFileSync(file, good);
    patchPreset(file, (stages) => change(stages.find((s) => s.name === "Land")!));
    await assert.rejects(loadTestPreset(file), message);
  };
  await refused((land) => void (land.executor = { type: "merge_queue", target: "main" }), /needs both target and check/);
  await refused((land) => void (land.executor = { type: "merge_queue", target: "refs/heads/main", check: "true" }), /names a branch of origin/);
  await refused((land) => void (land.rebase_on_start = true), /rebase_on_start is not for a merge_queue stage/);
  await refused((land) => void (land.workspace_provider = { type: "none" }), /needs a git-clone workspace_provider/);
  await refused((land) => void (land.executor = { type: "merge_queue", target: "main", check: "true", purpose: 12 }), /purpose/);
  fs.writeFileSync(file, good);
  await loadTestPreset(file);
  patchPreset(file, (stages) => {
    const land = stages.find((s) => s.name === "Land")!;
    land.executor = { ...(land.executor as Record<string, unknown>), purpose: "Lands each card on the trunk" };
  });
  await loadTestPreset(file);
});
