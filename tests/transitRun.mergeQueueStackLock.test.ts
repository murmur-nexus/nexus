// `touch_lock.stack`: a card stacks onto an overlapping card that is in the merge queue.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { done, world } from "./support/mergeQueueStack.js";

test("an overlapping card waits for the lock, then builds on the queued card and queues behind it", async () => {
  const w = await world("stack-lock", { titles: ["a", "b"], lock: true });
  w.does(0, `while [ ! -e ${path.join(w.repo.parent, "gates", "built")} ]; do sleep 0.05; done\n${w.writes(0, "shared.txt")}`);
  for (let n = 0; n < 4; n++) await w.tick();
  assert.equal((await w.card(1)).stage, "Build");
  assert.equal((await w.events(1, "touch-stacked")).length, 0);
  fs.writeFileSync(path.join(w.repo.parent, "gates", "built"), "");
  await w.until(() => w.tested(1) && w.tested(2), "both checks to run at once");
  assert.equal((await w.events(1, "touch-stacked")).length, 1);
  assert.deepEqual((await w.card(1)).dependsOn, [w.cards[0].cardId]);
  w.go(2);
  w.go(1);
  await w.until(done(w, 0, 1), "both to land");
  assert.deepEqual(w.landed(), [1, 2]);
  assert.deepEqual(w.show("shared.txt"), ["a", "b"]);
});

test("a card stacked on a card that is cancelled is rebuilt without its commits", async () => {
  const w = await world("stack-cancel", { titles: ["a", "b"], lock: true });
  await w.until(() => w.tested(1) && w.tested(2), "both checks to run");
  await w.board.write((tx) => tx.archiveCard(w.cards[0].cardId));
  w.go(1);
  w.go(2);
  await w.until(done(w, 1), "the successor to land alone");
  assert.deepEqual(w.show("shared.txt"), ["b"]);
  assert.equal((await w.events(1, "dependency-rebuild")).length, 1);
});
