// What a merge queue keeps of its trunk's check: it holds for the next driver,
// `retry` asks again, and a trunk that passes leaves the failure with the card.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cli } from "./support/intervene.js";
import { inStage, world, type World } from "./support/mergeQueue.js";

const isHeld = (w: World, i: number) => async () =>
  ((await w.board.listEvents({ cardId: w.cards[i].cardId, kinds: ["merge-queue"] })).at(-1)?.payload as { state?: string } | undefined)?.state === "held";

test("retry of a held card checks the trunk again", async () => {
  const w = await world("trunk-retry", { cards: [{ title: "card 1", stage: "Land" }] });
  const red = w.other("red.txt");
  w.go(1);
  await w.tick();
  await w.until(isHeld(w, 0), "the card held");
  const retried = await cli(w.projectDir, ["retry", "1"]);
  assert.equal(retried.code, 0, retried.err);
  await w.tick();
  await w.until(async () => w.trunkChecks().length === 2 && (await isHeld(w, 0)()), "held again");
  assert.deepEqual(w.trunkChecks(), [red, red]);
  assert.equal(w.tested(1).length, 2);
});

test("a new driver reads the trunk's result from the board, and an origin it cannot reach keeps the hold", async () => {
  const w = await world("trunk-kept", {
    cards: [
      { title: "card 1", stage: "Land" },
      { title: "card 2", stage: "Wait" },
    ],
  });
  const red = w.other("red.txt");
  w.go(1);
  w.go(2);
  await w.tick();
  await w.until(isHeld(w, 0), "card 1 held");
  w.engine = await w.newEngine();
  const moved = await cli(w.projectDir, ["mv", "2", "Land"]);
  assert.equal(moved.code, 0, moved.err);
  await w.tick();
  await w.until(isHeld(w, 1), "card 2 held");
  assert.deepEqual(w.trunkChecks(), [red]);

  const bare = path.join(w.repo.parent, "origin.git");
  fs.renameSync(bare, `${bare}.gone`);
  const runs = [w.tested(1).length, w.tested(2).length];
  await w.tick();
  assert.deepEqual([w.tested(1).length, w.tested(2).length], runs);
  assert.ok((await isHeld(w, 0)()) && (await isHeld(w, 1)()));
  fs.renameSync(`${bare}.gone`, bare);
});

test("a trunk that passes is checked once, and the failure is the card's own", async () => {
  const w = await world("trunk-green", { cards: [1, 2].map((n) => ({ title: `card ${n}`, stage: "Land" })) });
  const start = w.main();
  w.fail(1);
  w.go(1);
  w.go(2);
  await w.tick();
  await w.engine.drain();
  assert.equal((await w.card(0)).stage, "Build");
  assert.deepEqual(w.trunkChecks(), [start]);
  await w.until(inStage(w, 1, "Done"), "card 2 done");
  assert.deepEqual(w.trunkChecks(), [start]);
});
