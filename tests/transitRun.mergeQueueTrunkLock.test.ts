// `touch_lock.stack` and a failing trunk: a card that starts while an
// overlapping card is held does not build on it, so it can be the fix.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { done, world } from "./support/mergeQueueStack.js";

test("a card that starts while an overlapping card is held lands first and fixes the trunk", async () => {
  const w = await world("stack-trunk", { titles: ["a", "b"], lock: true });
  const other = path.join(w.repo.parent, "other");
  w.repo.git(["clone", "-q", w.bare, other], w.repo.parent);
  fs.writeFileSync(path.join(other, "bad.txt"), "bad\n");
  w.repo.git(["add", "bad.txt"], other);
  w.repo.git(["commit", "-q", "-m", "bad"], other);
  w.repo.git(["push", "-q", "origin", "HEAD:refs/heads/main"], other);
  // A parked card in the lock's span keeps the lock, so `b` declares no path until it starts.
  await w.board.write((tx) => {
    tx.setCardTouches(w.cards[1].cardId, []);
    tx.setCardStatus(w.cards[1].cardId, "parked");
  });
  w.does(1, `git rm -q bad.txt\ngit commit -qm fix\n${w.writes(1, "card-b.txt")}`);
  w.go(1);
  w.go(2);
  await w.tick();
  await w.until(async () => (await w.events(0, "merge-queue")).some((e) => (e.payload as { state: string }).state === "held"), "a held");

  await w.board.write((tx) => {
    tx.setCardTouches(w.cards[1].cardId, ["shared.txt"]);
    tx.setCardStatus(w.cards[1].cardId, "idle");
  });
  await w.until(done(w, 0, 1), "both to land");
  assert.deepEqual(w.landed(), [2, 1]);
  assert.equal((await w.events(1, "touch-stacked")).length, 0);
});
